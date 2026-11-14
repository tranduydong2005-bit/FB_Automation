import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { formatApiError } from '../components/PostFormHelpers';
import { pagesApi, postsApi } from '../lib/api';

export type BackgroundTaskStatus = 'running' | 'completed' | 'partial' | 'failed';

export interface BackgroundTaskFailure {
  id: string;
  label: string;
  error: string;
}

export interface BackgroundDeleteTask {
  id: string;
  kind: 'fb_posts' | 'app_posts';
  title: string;
  pageId?: string;
  total: number;
  done: number;
  succeededIds: string[];
  failures: BackgroundTaskFailure[];
  status: BackgroundTaskStatus;
  createdAt: string;
  finishedAt: string | null;
}

interface StartFbDeleteInput {
  pageId: string;
  pageName: string;
  items: Array<{ id: string; label: string }>;
}

interface StartAppPostDeleteInput {
  items: Array<{ id: string; label: string }>;
}

interface BackgroundTasksContextValue {
  tasks: BackgroundDeleteTask[];
  deletedFbPostIdsByPage: Record<string, string[]>;
  deletedAppPostIds: string[];
  startBulkDeleteFbPosts: (input: StartFbDeleteInput) => string;
  startBulkDeleteAppPosts: (input: StartAppPostDeleteInput) => string;
  dismissTask: (taskId: string) => void;
  clearFinishedTasks: () => void;
}

const BackgroundTasksContext = createContext<BackgroundTasksContextValue | null>(null);

const DEFAULT_DELETE_CONCURRENCY = 4;

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);

  async function loop() {
    while (nextIdx < items.length) {
      const currentIdx = nextIdx;
      nextIdx += 1;
      await worker(items[currentIdx]);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => loop()));
}

export function BackgroundTasksProvider({ children }: { children: ReactNode }) {
  const [tasks, setTasks] = useState<BackgroundDeleteTask[]>([]);
  const [deletedFbPostIdsByPage, setDeletedFbPostIdsByPage] = useState<Record<string, string[]>>({});
  const [deletedAppPostIds, setDeletedAppPostIds] = useState<string[]>([]);
  const seqRef = useRef(0);

  const updateTask = useCallback(
    (taskId: string, updater: (prev: BackgroundDeleteTask) => BackgroundDeleteTask) => {
      setTasks((prev) => prev.map((t) => (t.id === taskId ? updater(t) : t)));
    },
    []
  );

  const startBulkDeleteFbPosts = useCallback(
    ({ pageId, pageName, items }: StartFbDeleteInput): string => {
      seqRef.current += 1;
      const taskId = `bg-del-fb-${Date.now()}-${seqRef.current}`;
      const newTask: BackgroundDeleteTask = {
        id: taskId,
        kind: 'fb_posts',
        title: `Xóa ${items.length} bài trên Facebook (${pageName})`,
        pageId,
        total: items.length,
        done: 0,
        succeededIds: [],
        failures: [],
        status: 'running',
        createdAt: new Date().toISOString(),
        finishedAt: null,
      };
      setTasks((prev) => [newTask, ...prev].slice(0, 12));

      void (async () => {
        const succeededIds: string[] = [];
        const failures: BackgroundTaskFailure[] = [];

        await runWithConcurrency(items, DEFAULT_DELETE_CONCURRENCY, async (item) => {
          try {
            await pagesApi.deleteFacebookPost(pageId, item.id);
            succeededIds.push(item.id);
            setDeletedFbPostIdsByPage((prev) => {
              const existing = prev[pageId] || [];
              if (existing.includes(item.id)) return prev;
              return { ...prev, [pageId]: [...existing, item.id] };
            });
          } catch (err) {
            failures.push({
              id: item.id,
              label: item.label,
              error: formatApiError(err, 'Không xóa được bài viết'),
            });
          }

          updateTask(taskId, (t) => ({
            ...t,
            done: t.done + 1,
            succeededIds: [...succeededIds],
            failures: [...failures],
          }));
        });

        const finalStatus: BackgroundTaskStatus =
          failures.length === 0
            ? 'completed'
            : succeededIds.length > 0
              ? 'partial'
              : 'failed';

        updateTask(taskId, (t) => ({
          ...t,
          done: items.length,
          succeededIds,
          failures,
          status: finalStatus,
          finishedAt: new Date().toISOString(),
        }));
      })();

      return taskId;
    },
    [updateTask]
  );

  const startBulkDeleteAppPosts = useCallback(
    ({ items }: StartAppPostDeleteInput): string => {
      seqRef.current += 1;
      const taskId = `bg-del-post-${Date.now()}-${seqRef.current}`;
      const newTask: BackgroundDeleteTask = {
        id: taskId,
        kind: 'app_posts',
        title: `Xóa ${items.length} bài viết`,
        total: items.length,
        done: 0,
        succeededIds: [],
        failures: [],
        status: 'running',
        createdAt: new Date().toISOString(),
        finishedAt: null,
      };
      setTasks((prev) => [newTask, ...prev].slice(0, 12));

      void (async () => {
        const succeededIds: string[] = [];
        const failures: BackgroundTaskFailure[] = [];

        await runWithConcurrency(items, DEFAULT_DELETE_CONCURRENCY, async (item) => {
          try {
            await postsApi.remove(item.id);
            succeededIds.push(item.id);
            setDeletedAppPostIds((prev) => (prev.includes(item.id) ? prev : [...prev, item.id]));
          } catch (err) {
            failures.push({
              id: item.id,
              label: item.label,
              error: formatApiError(err, 'Không thể xóa bài viết'),
            });
          }

          updateTask(taskId, (t) => ({
            ...t,
            done: t.done + 1,
            succeededIds: [...succeededIds],
            failures: [...failures],
          }));
        });

        const finalStatus: BackgroundTaskStatus =
          failures.length === 0
            ? 'completed'
            : succeededIds.length > 0
              ? 'partial'
              : 'failed';

        updateTask(taskId, (t) => ({
          ...t,
          done: items.length,
          succeededIds,
          failures,
          status: finalStatus,
          finishedAt: new Date().toISOString(),
        }));
      })();

      return taskId;
    },
    [updateTask]
  );

  const dismissTask = useCallback((taskId: string) => {
    setTasks((prev) => prev.filter((t) => t.id !== taskId));
  }, []);

  const clearFinishedTasks = useCallback(() => {
    setTasks((prev) => prev.filter((t) => t.status === 'running'));
  }, []);

  const value = useMemo(
    () => ({
      tasks,
      deletedFbPostIdsByPage,
      deletedAppPostIds,
      startBulkDeleteFbPosts,
      startBulkDeleteAppPosts,
      dismissTask,
      clearFinishedTasks,
    }),
    [
      tasks,
      deletedFbPostIdsByPage,
      deletedAppPostIds,
      startBulkDeleteFbPosts,
      startBulkDeleteAppPosts,
      dismissTask,
      clearFinishedTasks,
    ]
  );

  return (
    <BackgroundTasksContext.Provider value={value}>
      {children}
    </BackgroundTasksContext.Provider>
  );
}

export function useBackgroundTasks(): BackgroundTasksContextValue {
  const ctx = useContext(BackgroundTasksContext);
  if (!ctx) {
    throw new Error('useBackgroundTasks must be used inside BackgroundTasksProvider');
  }
  return ctx;
}
