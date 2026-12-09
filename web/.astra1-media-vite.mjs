import { mergeConfig } from "vite";
import base from "./vite.config.ts";
export default mergeConfig(base, {server:{host:"127.0.0.1",port:27991,strictPort:true,proxy:{
  "/api":{target:"http://127.0.0.1:27990",ws:true,changeOrigin:true}
}}});
