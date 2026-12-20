// 首屏入口体积受限：更新提示与浏览器错误采集一起延后加载，共用一个分包。
export { initRumError } from "@surreal-ck/shared/rum-error-client";
export { installUpdateNotice, requestRefresh } from "./runtime-update";
