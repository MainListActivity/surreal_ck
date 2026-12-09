// 零依赖常量模块：客户端 bundle 只引用这里，不得引入 zod 等重依赖（传输预算保护）。
export const RUM_PATH = "/api/rum";
export const RUM_DEFAULT_SAMPLE_RATE = 0.2;
export const RUM_ERROR_PATH = "/api/rum/error";
