import { mount } from "svelte";
import Harness from "./shadcn-harness.svelte";

// 引用数据源：模拟 creditor 表三行，displayKey=name。
(window as unknown as { __refRows: unknown[] }).__refRows = [
  { id: "creditor:c1", name: "甲债权人", amount: 1200 },
  { id: "creditor:c2", name: "乙银行", amount: 3400 },
  { id: "creditor:c3", name: "丙供应商", amount: 560 },
];

mount(Harness, { target: document.getElementById("app")! });
