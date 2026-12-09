export const getDeployProgressActionLabel = (action?: unknown) => String(action || '');
export const getErrorMessage = (error: any) => String(error?.message || error || '');
export const isNotFoundError = (error: any) => Number(error?.status || error?.response?.status) === 404;
