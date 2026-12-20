/**
 * View creation, validation, preview, editing, and deletion UI.
 */
import { state, persistState } from './state.js';
import { backendApi } from './api.js';
import { openModal, closeModal, registerModalCloseHandler } from './modals.js';
import { refreshSchema } from './sidebar.js';
import { clearSelection, loadTableColumns, loadTableData } from './grid.js';
import { showEmptyState, updateStatus, updateToolbarButtons } from './ui.js';
import { formatCellValueAsText, getErrorMessage } from './utils.js';
import { handleTextareaTab, resetTextareaTabFocusEscape } from './text-editor.js';
import { invalidateAllCounts } from './count-cache.js';
import {
    isViewDefinitionConflictError,
    isViewSourceChangedError,
    isViewDefinitionSnapshotCurrent,
    isViewTriggerSnapshotCurrent,
    sqlCommentRanges
} from '../../../src/core/view-utils.ts';
import { assertUsableSqlIdentifier } from '../../../src/core/sql-utils.ts';
import {
    holdsDirectionControl,
    readBackDirectionControls,
    writeOutDirectionControls,
    writeOutTypedDirectionControls
} from './direction-controls.js';

let editingViewName = null;
let editingViewDefinitionSql;
let editingViewDefinitionTriggers;
let activeViewModalSession = 0;
let activePreviewRequest = 0;
let activeViewConnectionGeneration = 0;
let activeViewContentGeneration = 0;
let viewSourceRequiresReload = false;
const savingViewSessions = new Set();
const droppingViews = new Set();

registerModalCloseHandler('viewModal', () => {
    activeViewModalSession++;
    activePreviewRequest++;
    editingViewName = null;
    editingViewDefinitionSql = undefined;
    editingViewDefinitionTriggers = undefined;
});

function getElements() {
    return {
        title: document.getElementById('viewModalTitle'),
        name: document.getElementById('viewNameInput'),
        sql: document.getElementById('viewSelectSql'),
        sqlBackdrop: document.getElementById('viewSelectSqlBackdrop'),
        feedback: document.getElementById('viewValidationStatus'),
        preview: document.getElementById('viewPreview'),
        triggerOptions: document.getElementById('viewTriggerOptions'),
        triggerSummary: document.getElementById('viewTriggerSummary'),
        preserveTriggers: document.getElementById('viewPreserveTriggers'),
        openInVsCode: document.getElementById('btnOpenViewInVsCode'),
        reloadLatest: document.getElementById('btnReloadViewDefinition'),
        save: document.getElementById('btnSaveView')
    };
}

/**
 * The editor wraps its lines. Under it, a layer holds the same text laid out
 * the same way (viewer.css .view-sql-backdrop) with the comments as SQLite
 * reads them tinted, so a row that wrapping starts inside a comment shows as
 * comment.
 */
function syncViewSqlEditor() {
    const { sql, sqlBackdrop } = getElements();
    if (!sql || !sqlBackdrop) return;
    const text = sql.value;
    const parts = [];
    let at = 0;
    for (const [start, end] of sqlCommentRanges(text)) {
        if (start > at) parts.push(document.createTextNode(text.slice(at, start)));
        const comment = document.createElement('span');
        comment.className = 'view-sql-comment';
        comment.textContent = text.slice(start, end);
        parts.push(comment);
        at = end;
    }
    // The editor shows a row after a final line break, and the layer scrolls
    // as far as the editor does: one more row keeps it from stopping short.
    parts.push(document.createTextNode(`${text.slice(at)}\n `));
    sqlBackdrop.replaceChildren(...parts);
    syncViewSqlBackdrop();
}

/** Fit the comment layer to the inside of the editor and scroll it with it. */
function syncViewSqlBackdrop() {
    const { sql, sqlBackdrop } = getElements();
    if (!sql || !sqlBackdrop) return;
    Object.assign(sqlBackdrop.style, {
        top: `${sql.offsetTop + sql.clientTop}px`,
        left: `${sql.offsetLeft + sql.clientLeft}px`,
        width: `${sql.clientWidth}px`,
        height: `${sql.clientHeight}px`
    });
    sqlBackdrop.scrollTop = sql.scrollTop;
    sqlBackdrop.scrollLeft = sql.scrollLeft;
}

/**
 * A bidirectional control or direction mark typed or pasted into the editor
 * is written out as the editor shows stored ones (direction-controls.js), the
 * caret kept after the same text. Ordinary typing leaves the value alone, so
 * the editor's own undo keeps working.
 */
function writeOutTypedControls(event) {
    const sql = event.target;
    if (event.isComposing || !holdsDirectionControl(sql.value)) return;
    const caret = sql.selectionEnd ?? sql.value.length;
    const before = writeOutTypedDirectionControls(sql.value.slice(0, caret));
    sql.value = before + writeOutTypedDirectionControls(sql.value.slice(caret));
    sql.setSelectionRange?.(before.length, before.length);
}

/** Show the editor's text from its start: caret and scroll at the top left. */
function showViewSqlFromStart() {
    const { sql } = getElements();
    if (!sql) return;
    sql.setSelectionRange?.(0, 0);
    sql.scrollTop = 0;
    sql.scrollLeft = 0;
    // The editor has its size only once its dialog shows.
    syncViewSqlBackdrop();
}

function loadViewSqlEditor(text) {
    getElements().sql.value = writeOutDirectionControls(text);
    syncViewSqlEditor();
    showViewSqlFromStart();
}

function setFeedback(message, isError = false) {
    const feedback = getElements().feedback;
    if (!feedback) return;
    feedback.textContent = message;
    feedback.classList.toggle('view-feedback-error', isError);
}

function clearPreview() {
    const preview = getElements().preview;
    if (!preview) return;
    preview.replaceChildren();
    preview.hidden = true;
}

function renderPreview(result) {
    const preview = getElements().preview;
    if (!preview) return;
    preview.replaceChildren();

    const headers = result?.headers ?? [];
    const rows = result?.rows ?? [];
    const table = document.createElement('table');
    table.className = 'view-preview-table';

    const thead = document.createElement('thead');
    const headerRow = document.createElement('tr');
    for (const header of headers) {
        const th = document.createElement('th');
        th.textContent = String(header);
        headerRow.appendChild(th);
    }
    thead.appendChild(headerRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    for (const [rowIndex, row] of rows.entries()) {
        const tr = document.createElement('tr');
        for (const [columnIndex, value] of row.entries()) {
            const td = document.createElement('td');
            td.textContent = result?.exactIntegerTexts?.[rowIndex]?.[columnIndex]
                ?? formatCellValueAsText(value);
            tr.appendChild(td);
        }
        tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    preview.appendChild(table);
    preview.hidden = false;
}

function getDraft() {
    const elements = getElements();
    return {
        name: elements.name?.value ?? '',
        selectSql: readBackDirectionControls(elements.sql?.value ?? '').trim(),
        preserveTriggers: elements.preserveTriggers?.checked !== false
    };
}

function getDraftInputError(draft) {
    try {
        assertUsableSqlIdentifier(draft.name, 'View name');
    } catch (err) {
        return getErrorMessage(err);
    }
    if (!draft.selectSql) return 'A SELECT definition is required.';
    return null;
}

function draftsMatch(left, right) {
    return left.name === right.name
        && left.selectSql === right.selectSql
        && left.preserveTriggers === right.preserveTriggers;
}

function applyViewDefinitionToEditor(definition) {
    const elements = getElements();
    editingViewDefinitionSql = definition.sql;
    editingViewDefinitionTriggers = (definition.triggers ?? []).map(trigger => ({
        identifier: trigger.identifier,
        sql: trigger.sql,
        ...(trigger.temporary ? { temporary: true } : {})
    }));
    loadViewSqlEditor(definition.selectSql);
    elements.preserveTriggers.checked = true;

    const triggerCount = definition.triggers?.length ?? 0;
    elements.triggerOptions.hidden = triggerCount === 0;
    elements.triggerSummary.textContent = triggerCount === 1
        ? `Preserve trigger: ${definition.triggers[0].identifier}`
        : `Preserve ${triggerCount} INSTEAD OF triggers`;
}

function hideReloadDefinitionOffer() {
    viewSourceRequiresReload = false;
    const reloadLatest = getElements().reloadLatest;
    if (reloadLatest) reloadLatest.hidden = true;
}

function showDefinitionConflict(sourceChanged = false) {
    viewSourceRequiresReload = sourceChanged;
    setFeedback(
        sourceChanged
            ? 'The database file changed on disk. Your draft was not saved. Reload Database to read the latest definition; unsaved database changes require confirmation.'
            : 'This view changed outside this editor. Your draft was not saved. Reload the latest definition before saving again.',
        true
    );
    const reloadLatest = getElements().reloadLatest;
    if (reloadLatest) {
        reloadLatest.hidden = false;
        reloadLatest.textContent = sourceChanged ? 'Reload Database' : 'Reload Latest Definition';
    }
}

export function initViews() {
    const sqlEditor = document.getElementById('viewSelectSql');
    sqlEditor?.addEventListener('keydown', handleTextareaTab);
    sqlEditor?.addEventListener('blur', () => resetTextareaTabFocusEscape(sqlEditor));
    sqlEditor?.addEventListener('input', event => {
        writeOutTypedControls(event);
        syncViewSqlEditor();
    });
    sqlEditor?.addEventListener('scroll', syncViewSqlBackdrop);
    // A resized editor, or one whose scrollbar comes or goes, wraps anew.
    if (sqlEditor && typeof ResizeObserver === 'function') {
        new ResizeObserver(syncViewSqlBackdrop).observe(sqlEditor);
    }
    document.getElementById('btnValidateView')?.addEventListener('click', () => validateDraft());
    document.getElementById('btnPreviewView')?.addEventListener('click', previewDraft);
    document.getElementById('btnSaveView')?.addEventListener('click', saveDraft);
    document.getElementById('btnOpenViewInVsCode')?.addEventListener('click', openDraftInVsCode);
    document.getElementById('btnReloadViewDefinition')?.addEventListener('click', reloadLatestViewDefinition);
}

export function openCreateViewModal() {
    if (state.isReadOnly) {
        updateStatus('Document is read-only');
        return;
    }
    activeViewModalSession++;
    activeViewConnectionGeneration = state.connectionGeneration;
    activeViewContentGeneration = state.contentGeneration;
    editingViewName = null;
    editingViewDefinitionSql = undefined;
    editingViewDefinitionTriggers = undefined;
    const elements = getElements();
    resetTextareaTabFocusEscape(elements.sql);
    elements.title.textContent = 'Create View';
    elements.name.value = '';
    elements.name.disabled = false;
    loadViewSqlEditor('SELECT 1 AS value');
    elements.sql.disabled = false;
    elements.triggerOptions.hidden = true;
    elements.preserveTriggers.checked = true;
    elements.preserveTriggers.disabled = false;
    elements.openInVsCode.hidden = true;
    hideReloadDefinitionOffer();
    elements.save.textContent = 'Create View';
    elements.save.disabled = false;
    elements.reloadLatest.disabled = false;
    setFeedback('');
    clearPreview();
    openModal('viewModal');
    // As in openEditViewModal: set the start again once the dialog shows.
    showViewSqlFromStart();
}

export async function openEditViewModal(view) {
    const modalSession = ++activeViewModalSession;
    activeViewConnectionGeneration = state.connectionGeneration;
    activeViewContentGeneration = state.contentGeneration;
    const isSuperseded = () => modalSession !== activeViewModalSession;
    try {
        updateStatus(`Loading view "${view}"...`);
        const definition = await backendApi.getViewDefinition(view);
        if (isSuperseded()) return;
        editingViewName = view;

        const elements = getElements();
        resetTextareaTabFocusEscape(elements.sql);
        elements.title.textContent = 'Edit View';
        elements.name.value = view;
        elements.name.disabled = true;
        applyViewDefinitionToEditor(definition);
        elements.sql.disabled = false;
        elements.preserveTriggers.disabled = false;
        elements.save.textContent = 'Save View';
        elements.save.disabled = false;
        elements.openInVsCode.hidden = !document.getElementById('vscode-env');
        hideReloadDefinitionOffer();
        elements.reloadLatest.disabled = false;

        setFeedback('');
        clearPreview();
        openModal('viewModal');
        // A scroll offset from an earlier session comes back when the
        // dialog shows, so the start is set again once it is shown.
        showViewSqlFromStart();
        updateStatus('Ready');
    } catch (err) {
        if (!isSuperseded()) updateStatus(`Error: ${getErrorMessage(err)}`);
    }
}

function isCurrentModalSession(modalSession) {
    const modal = document.getElementById('viewModal');
    return modalSession === activeViewModalSession && modal && !modal.classList.contains('hidden');
}

async function validateDraft(draft = getDraft(), modalSession = activeViewModalSession) {
    const intent = editingViewName ? 'edit' : 'create';
    const canUpdateFeedback = () => isCurrentModalSession(modalSession)
        && draftsMatch(draft, getDraft());
    const inputError = getDraftInputError(draft);
    if (inputError) {
        if (canUpdateFeedback()) setFeedback(inputError, true);
        return false;
    }

    try {
        if (canUpdateFeedback()) setFeedback('Validating with SQLite...');
        await backendApi.validateViewDefinition(draft.name, draft.selectSql, intent);
        if (canUpdateFeedback()) setFeedback('Definition is valid.');
        return true;
    } catch (err) {
        if (canUpdateFeedback()) setFeedback(getErrorMessage(err), true);
        return false;
    }
}

async function previewDraft() {
    const modalSession = activeViewModalSession;
    const previewRequest = ++activePreviewRequest;
    const draft = getDraft();
    const intent = editingViewName ? 'edit' : 'create';
    const isCurrentPreview = () => previewRequest === activePreviewRequest
        && isCurrentModalSession(modalSession)
        && draftsMatch(draft, getDraft());
    const inputError = getDraftInputError(draft);
    if (inputError) {
        if (isCurrentPreview()) {
            setFeedback(inputError, true);
        }
        return;
    }

    try {
        if (isCurrentPreview()) setFeedback('Compiling preview...');
        const result = await backendApi.previewViewDefinition(
            draft.name,
            draft.selectSql,
            50,
            intent
        );
        if (!isCurrentPreview()) return;
        renderPreview(result);
        const rowCount = result?.rows?.length ?? 0;
        setFeedback(`Preview returned ${rowCount} row${rowCount === 1 ? '' : 's'} (maximum 50).`);
    } catch (err) {
        if (!isCurrentPreview()) return;
        clearPreview();
        setFeedback(getErrorMessage(err), true);
    }
}

async function saveDraft() {
    if (state.isReadOnly) {
        setFeedback('Document is read-only.', true);
        return;
    }
    // The modal can be closed and reused while SQLite validation is pending.
    // Snapshot every mutation input and require the same visible modal session
    // before starting the write, so an old Save cannot target a newer draft.
    const modalSession = activeViewModalSession;
    if (savingViewSessions.has(modalSession)) return;
    if (activeViewConnectionGeneration !== state.connectionGeneration
        || activeViewContentGeneration !== state.contentGeneration) {
        setFeedback('Database content changed. Close and reopen this editor.', true);
        return;
    }
    const draft = getDraft();
    const targetView = editingViewName;
    const targetDefinitionSql = editingViewDefinitionSql;
    const targetDefinitionTriggers = editingViewDefinitionTriggers;
    const targetConnectionGeneration = activeViewConnectionGeneration;
    savingViewSessions.add(modalSession);
    const saveElements = getElements();
    const saveButton = saveElements.save;
    const nameInput = saveElements.name;
    const sqlEditor = saveElements.sql;
    const preserveTriggers = saveElements.preserveTriggers;
    const reloadLatest = saveElements.reloadLatest;
    const draftInputDisabledStates = [nameInput, sqlEditor, preserveTriggers]
        .map(element => element?.disabled);
    if (saveButton) saveButton.disabled = true;
    for (const element of [nameInput, sqlEditor, preserveTriggers]) {
        if (element) element.disabled = true;
    }
    if (reloadLatest) reloadLatest.disabled = true;
    hideReloadDefinitionOffer();
    try {
        if (!await validateDraft(draft, modalSession)) return;
        if (!isCurrentModalSession(modalSession)) return;
        if (activeViewConnectionGeneration !== state.connectionGeneration
            || activeViewContentGeneration !== state.contentGeneration) return;

        if (targetView) {
            const currentDefinition = await backendApi.getViewDefinition(targetView);
            if (!isCurrentModalSession(modalSession)) return;
            if (!isViewDefinitionSnapshotCurrent(targetDefinitionSql, currentDefinition.sql)
                || !isViewTriggerSnapshotCurrent(
                    targetDefinitionTriggers,
                    currentDefinition.triggers
                )) {
                showDefinitionConflict();
                return;
            }
        }

        setFeedback(targetView ? 'Replacing view atomically...' : 'Creating view...');
        const result = targetView
            ? await backendApi.editView(
                targetView,
                draft.selectSql,
                draft.preserveTriggers,
                targetDefinitionSql,
                targetDefinitionTriggers
            )
            : await backendApi.createView(draft.name, draft.selectSql);
        if (result?.cancelled) {
            if (isCurrentModalSession(modalSession)) setFeedback('Edit cancelled.');
            return;
        }

        const changedView = targetView ?? draft.name;
        const ownsModal = isCurrentModalSession(modalSession);
        const targetConnectionIsCurrent = () => (
            targetConnectionGeneration === state.connectionGeneration
        );
        // A redefined view is a different query — and any OTHER view that
        // projects it changed row set too, without a table switch to
        // invalidate for it (the modal can edit view B while view A stays
        // selected). Wholesale invalidation is the only sound scope here;
        // it costs one count refetch on the next load.
        if (targetConnectionIsCurrent()) invalidateAllCounts();
        let closedSession;
        if (ownsModal) {
            closeModal('viewModal');
            closedSession = activeViewModalSession;
        }
        // A host content refresh can close the editor before this mutation
        // reply arrives. Its modal session is stale, but the committed schema
        // change still has to be reconciled against the same live connection.
        if (!targetConnectionIsCurrent()) return;
        const schemaRefreshed = await refreshSchema();
        if (schemaRefreshed
            && targetConnectionIsCurrent()
            && state.selectedTable === changedView
            && state.selectedTableType === 'view') {
            clearSelection();
            persistState();
            if (await loadTableColumns()) await loadTableData(true, false);
        }
        if (ownsModal
            && activeViewModalSession === closedSession
            && targetConnectionIsCurrent()) {
            updateStatus(`View "${changedView}" ${targetView ? 'updated' : 'created'} - Ctrl+S to save`, { clearOnRefresh: true });
        }
    } catch (err) {
        if (isCurrentModalSession(modalSession)) {
            if (targetView && isViewSourceChangedError(err)) showDefinitionConflict(true);
            else if (targetView && isViewDefinitionConflictError(err)) showDefinitionConflict();
            else setFeedback(getErrorMessage(err), true);
        }
        if (modalSession === activeViewModalSession) updateStatus(`Error: ${getErrorMessage(err)}`);
    } finally {
        savingViewSessions.delete(modalSession);
        if (modalSession === activeViewModalSession) {
            if (saveButton) saveButton.disabled = false;
            if (reloadLatest) reloadLatest.disabled = false;
            [nameInput, sqlEditor, preserveTriggers].forEach((element, index) => {
                if (element) element.disabled = draftInputDisabledStates[index];
            });
        }
    }
}

async function reloadLatestViewDefinition() {
    const modalSession = activeViewModalSession;
    const targetView = editingViewName;
    if (!targetView || !isCurrentModalSession(modalSession)) return;

    const elements = getElements();
    const draftControls = [elements.name, elements.sql, elements.preserveTriggers, elements.save];
    const disabledStates = draftControls.map(element => element?.disabled);
    const reloadDisabled = elements.reloadLatest?.disabled;
    for (const element of draftControls) {
        if (element) element.disabled = true;
    }
    if (elements.reloadLatest) elements.reloadLatest.disabled = true;
    try {
        if (viewSourceRequiresReload) {
            // A WASM snapshot cannot reload just one schema object without
            // discarding or merging unrelated edits. Use the document's guarded
            // Reload flow and keep the draft intact if its prompt is cancelled.
            await backendApi.refreshFile();
            if (state.contentRefreshPromise) await state.contentRefreshPromise;
            if (isCurrentModalSession(modalSession)) closeModal('viewModal');
            updateStatus(`Database reloaded. Reopen "${targetView}" to review its latest definition.`);
            return;
        }
        setFeedback('Loading the latest view definition...');
        const definition = await backendApi.getViewDefinition(targetView);
        if (!isCurrentModalSession(modalSession) || editingViewName !== targetView) return;
        applyViewDefinitionToEditor(definition);
        activePreviewRequest++;
        clearPreview();
        hideReloadDefinitionOffer();
        setFeedback('Latest definition loaded. Review it before saving.');
    } catch (err) {
        if (isCurrentModalSession(modalSession) && editingViewName === targetView) {
            const message = getErrorMessage(err);
            setFeedback(/^(Canceled|Cancelled)$/i.test(message)
                ? 'Reload cancelled. Your draft is unchanged.' : message, true);
        }
    } finally {
        if (isCurrentModalSession(modalSession) && editingViewName === targetView) {
            draftControls.forEach((element, index) => {
                if (element) element.disabled = disabledStates[index];
            });
            if (elements.reloadLatest) elements.reloadLatest.disabled = reloadDisabled;
        }
    }
}

async function openDraftInVsCode() {
    const modalSession = activeViewModalSession;
    const targetView = editingViewName;
    if (!targetView) return;
    const isCurrentRequest = () => modalSession === activeViewModalSession
        && editingViewName === targetView;
    const modal = document.getElementById('viewModal');
    // Dismiss the focused control before opening another editor group. Hiding
    // it after the handoff can reactivate the originating webview's group.
    modal?.classList.add('hidden');
    try {
        const webviewId = document.getElementById('vscode-env')?.dataset.webviewId;
        await backendApi.openViewEditor(targetView, webviewId);
        if (!isCurrentRequest()) return;
        closeModal('viewModal', null, { restoreFocus: false });
        updateStatus(`Editing view "${targetView}" in VS Code`);
    } catch (err) {
        if (isCurrentRequest()) {
            modal?.classList.remove('hidden');
            setFeedback(getErrorMessage(err), true);
            getElements().openInVsCode?.focus();
        }
    }
}

export async function dropViewFromSidebar(view) {
    if (state.isReadOnly) {
        updateStatus('Document is read-only');
        return;
    }

    if (droppingViews.has(view)) return;
    droppingViews.add(view);
    try {
        const result = await backendApi.dropView(view);
        if (result?.cancelled) {
            updateStatus('Drop view cancelled');
            return;
        }

        if (state.selectedTable === view && state.selectedTableType === 'view') {
            clearSelection();
            state.selectedTable = null;
            state.selectedTableType = 'table';
            state.renderedTable = null;
            state.tableColumns = [];
            state.gridData = [];
            state.gridExactIntegerTexts = {};
            state.gridOversizedCells = {};
            state.gridReadOnlyRowReasons = {};
            document.getElementById('tableNameLabel').textContent = 'No table selected';
            document.getElementById('tableNameLabel').title = '';
            showEmptyState();
            updateToolbarButtons();
            persistState();
        }
        await refreshSchema();
        updateStatus(`View "${view}" dropped - Ctrl+S to save`, { clearOnRefresh: true });
    } catch (err) {
        updateStatus(`Error: ${getErrorMessage(err)}`);
    } finally {
        droppingViews.delete(view);
    }
}
