import { Route, Routes } from 'react-router';

export const App = () => (
  <Routes>
    <Route path="/" element={(
      <main className="mx-auto max-w-3xl px-6 py-16">
        <h1 className="text-4xl font-semibold tracking-tight">DropVault</h1>
        <p className="mt-3 text-lg text-slate-600">Limited in-game offers</p>
      </main>
    )} />
  </Routes>
);
