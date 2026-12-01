/**
 * What the browser viewer does, under the file picker. Each claim matches
 * components/Capabilities.tsx, which notes where the browser differs from
 * VS Code and the desktop app; check there before editing.
 */
const points = [
  {
    term: 'Browse and filter',
    detail:
      'Pick a table or view in the sidebar. Sort by any column, filter one column or the whole table, and pin rows and columns while you scroll. Images, audio and video stored in a cell play in place, and other bytes open in a hex view.'
  },
  {
    term: 'Edit, then download',
    detail:
      'Double-click a cell to change it, add or delete rows and columns, or create a table. Your original file stays as it was. To keep the edits, download the edited database.'
  },
  {
    term: 'Run SQL and export',
    detail:
      'Write a SELECT with ? parameters and page through up to 1,000 result rows. Export a table, or just the selected rows, as CSV, JSON or SQL INSERT statements.'
  },
  {
    term: 'Your file stays on your computer',
    detail:
      'The page reads the file from your disk, and SQLite, compiled to WebAssembly, opens it in a Web Worker. No server receives the database.'
  }
];

export default function DemoAbout() {
  return (
    <section aria-labelledby="demo-about" className="mt-20 border-t border-edge pt-14">
      <h2 id="demo-about" className="text-2xl font-bold tracking-[-0.025em] sm:text-3xl">
        A SQLite viewer that runs in your browser
      </h2>
      <dl className="mt-8 grid gap-x-12 gap-y-8 md:grid-cols-2">
        {points.map(({ term, detail }) => (
          <div key={term}>
            <dt className="text-lg font-semibold">{term}</dt>
            <dd className="mt-2 max-w-[60ch] text-[0.9375rem] leading-relaxed text-subtle-foreground">{detail}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
