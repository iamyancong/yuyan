/** 测试桩：可由用例控制的部署 API。 */
export interface BatchCall {
  signal?: AbortSignal;
}

export const control: {
  batchCalls: BatchCall[];
  handler: (call: BatchCall) => Promise<{ items: any[] }>;
} = {
  batchCalls: [],
  handler: async () => ({ items: [] }),
};

export const listDeployTargetRuntimeSnapshots = (signal?: AbortSignal) => {
  const call: BatchCall = { signal };
  control.batchCalls.push(call);
  return control.handler(call);
};
export const getTargetDeployProgress = async () => ({ running: false });
export const subscribeDeployEvents = (_options?: unknown) => new Promise<void>(() => {});
