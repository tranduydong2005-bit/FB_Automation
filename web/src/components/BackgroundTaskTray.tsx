import { AlertTriangle, CheckCircle2, Loader2, X, XCircle } from 'lucide-react';
import { useBackgroundTasks } from '../context/BackgroundTasksContext';

export function BackgroundTaskTray() {
  const { tasks, dismissTask, clearFinishedTasks } = useBackgroundTasks();

  if (tasks.length === 0) return null;

  const hasFinished = tasks.some((t) => t.status !== 'running');

  return (
    <div
      aria-label="Tiến trình chạy nền"
      className="fixed bottom-4 right-4 z-50 flex w-96 max-w-[calc(100vw-2rem)] flex-col gap-2"
    >
      {tasks.length > 1 && hasFinished && (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={clearFinishedTasks}
            className="rounded-lg border border-slate-200 bg-white/95 px-2.5 py-1 text-[11px] font-medium text-slate-600 shadow-sm hover:bg-slate-50"
          >
            Đóng các tác vụ đã xong
          </button>
        </div>
      )}

      {tasks.slice(0, 4).map((task) => {
        const pct = task.total > 0 ? Math.round((task.done / task.total) * 100) : 0;

        return (
          <div
            key={task.id}
            className={`rounded-xl border bg-white/95 p-3 text-xs shadow-lg backdrop-blur ${
              task.status === 'running'
                ? 'border-indigo-200'
                : task.status === 'completed'
                  ? 'border-emerald-200'
                  : task.status === 'partial'
                    ? 'border-amber-300'
                    : 'border-rose-300'
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 items-start gap-2">
                {task.status === 'running' && (
                  <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-indigo-600" />
                )}
                {task.status === 'completed' && (
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                )}
                {task.status === 'partial' && (
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                )}
                {task.status === 'failed' && (
                  <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
                )}

                <div className="min-w-0">
                  <div className="truncate font-semibold text-slate-900">{task.title}</div>
                  <div className="mt-0.5 text-[11px] text-slate-600">
                    {task.status === 'running' && (
                      <>
                        Đang xóa chạy nền ({task.done}/{task.total}) — bạn có thể chuyển mục khác.
                      </>
                    )}
                    {task.status === 'completed' && (
                      <span className="text-emerald-700">
                        Đã xóa xong {task.succeededIds.length}/{task.total} bài viết.
                      </span>
                    )}
                    {task.status === 'partial' && (
                      <span className="text-amber-800">
                        Đã xóa {task.succeededIds.length}/{task.total} bài ({task.failures.length} lỗi).
                      </span>
                    )}
                    {task.status === 'failed' && (
                      <span className="text-rose-700">
                        Không xóa được ({task.failures.length}/{task.total} lỗi).
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {task.status !== 'running' && (
                <button
                  type="button"
                  aria-label="Đóng thông báo"
                  onClick={() => dismissTask(task.id)}
                  className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {task.status === 'running' && (
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                <div
                  className="h-full bg-indigo-600 transition-all duration-200"
                  style={{ width: `${pct}%` }}
                />
              </div>
            )}

            {task.failures.length > 0 && task.status !== 'running' && (
              <ul className="mt-2 space-y-1 rounded-lg border border-rose-100 bg-rose-50/70 px-2.5 py-1.5 text-[11px] text-rose-800">
                {task.failures.slice(0, 2).map((f) => (
                  <li key={f.id} className="truncate" title={f.error}>
                    • {f.label}: {f.error}
                  </li>
                ))}
                {task.failures.length > 2 && (
                  <li className="text-rose-600">...và {task.failures.length - 2} lỗi khác</li>
                )}
              </ul>
            )}
          </div>
        );
      })}
    </div>
  );
}
