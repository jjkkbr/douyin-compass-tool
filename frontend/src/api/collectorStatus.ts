import { computed, ref } from 'vue';
import { apiClient } from './client';

interface CollectorQueue {
  busy: boolean;
  pendingCount: number;
  currentTask: string | null;
}

export const collectorQueue = ref<CollectorQueue>();
let polling = false;

export const collectorQueueText = computed(() => {
  const queue = collectorQueue.value;
  if (!queue || (!queue.busy && !queue.pendingCount)) return '';
  return `${queue.currentTask || '采集任务启动中'} · ${queue.pendingCount} 项等待`;
});

export async function refreshCollectorQueue(): Promise<void> {
  if (polling) return;
  polling = true;
  try {
    const { data } = await apiClient.get('/collector/status', { timeout: 5000 });
    collectorQueue.value = data.status.queue;
  } catch {
    // Keep the last known queue during a brief connection failure.
  } finally {
    polling = false;
  }
}
