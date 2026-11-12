import { Construction } from 'lucide-react';

export function PlaceholderPage({
  title,
  phase,
  description,
}: {
  title: string;
  phase: 'Đợt 2' | 'Đợt 3';
  description: string;
}) {
  return (
    <div className="mx-auto max-w-2xl py-10">
      <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-8 text-center shadow-xs">
        <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-slate-100 text-slate-700">
          <Construction className="h-6 w-6" />
        </div>
        <span className="inline-block rounded-full bg-slate-100 px-3 py-1 text-xs font-semibold text-slate-700">
          Frontend {phase}
        </span>
        <h1 className="mt-3 text-lg font-bold text-slate-900">{title}</h1>
        <p className="mt-2 text-sm text-slate-600">{description}</p>
      </div>
    </div>
  );
}
