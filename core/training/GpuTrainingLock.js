import sharedLock from './GpuTrainingLock.cjs';

export const { GpuTrainingLock, gpuTrainingLock } = sharedLock;
export default GpuTrainingLock;
