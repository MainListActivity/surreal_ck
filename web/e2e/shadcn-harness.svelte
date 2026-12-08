<script lang="ts">
  import { SelectMenu, type SelectMenuOption } from "../src/lib/components/ui/select/index.js";
  import * as Dialog from "../src/lib/components/ui/dialog/index.js";
  import * as AlertDialog from "../src/lib/components/ui/alert-dialog/index.js";
  import RecordPicker from "../src/components/RecordPicker.svelte";
  import CheckIcon from "@lucide/svelte/icons/check";
  import XIcon from "@lucide/svelte/icons/x";

  const options: SelectMenuOption[] = [
    { value: "alpha", label: "甲方案", icon: CheckIcon },
    { value: "beta", label: "乙方案", icon: XIcon },
    { value: "gamma", label: "禁用项", disabled: true },
  ];
  const clearableOptions: SelectMenuOption[] = [
    ...options,
    { value: "", label: "清除选择" },
  ];

  let selected = $state("unmatched-initial");
  let emptySelected = $state("beta");
  let lastChange = $state("none");

  // store 驱动弹窗：模拟现有 modal store 的 open 布尔 + bind:open 接线。
  let dialogOpen = $state(false);
  let alertOpen = $state(false);
  let dialogEvents = $state<string[]>([]);

  let picked = $state<string | null>(null);
  let pickedLog = $state("none");

  function handleDialogChange(next: boolean) {
    dialogEvents = [...dialogEvents, next ? "open" : "close"];
  }
</script>

<div data-testid="harness">
  <div data-testid="select-basic">
    <SelectMenu
      value={selected}
      {options}
      placeholder="选择一个方案"
      ariaLabel="方案选择"
      onChange={(v) => { selected = v; lastChange = v === "" ? "empty" : v; }}
    />
  </div>
  <div data-testid="select-empty-clear">
    <SelectMenu
      value={emptySelected}
      options={clearableOptions}
      ariaLabel="可清除选择"
      onChange={(v) => { emptySelected = v; }}
    />
  </div>
  <div data-testid="select-disabled">
    <SelectMenu value="alpha" {options} disabled ariaLabel="禁用选择" onChange={() => {}} />
  </div>
  <output data-testid="select-result">{lastChange}</output>

  <button data-testid="open-dialog" onclick={() => (dialogOpen = true)}>打开弹窗</button>
  <Dialog.Root bind:open={dialogOpen} onOpenChange={handleDialogChange}>
    <Dialog.Content data-testid="dialog-content">
      <Dialog.Header>
        <Dialog.Title>测试弹窗</Dialog.Title>
      </Dialog.Header>
      <input data-testid="dialog-input" placeholder="焦点目标" />
      <Dialog.Footer>
        <button data-testid="dialog-confirm" onclick={() => (dialogOpen = false)}>确认</button>
      </Dialog.Footer>
    </Dialog.Content>
  </Dialog.Root>
  <output data-testid="dialog-events">{dialogEvents.join(",")}</output>

  <button data-testid="open-alert" onclick={() => (alertOpen = true)}>打开确认框</button>
  <AlertDialog.Root bind:open={alertOpen}>
    <AlertDialog.Content data-testid="alert-content">
      <AlertDialog.Header>
        <AlertDialog.Title>确认操作</AlertDialog.Title>
        <AlertDialog.Description>确认或取消。</AlertDialog.Description>
      </AlertDialog.Header>
      <AlertDialog.Footer>
        <AlertDialog.Cancel data-testid="alert-cancel">取消</AlertDialog.Cancel>
        <button data-testid="alert-action" onclick={() => (alertOpen = false)}>执行</button>
      </AlertDialog.Footer>
    </AlertDialog.Content>
  </AlertDialog.Root>

  <div data-testid="picker-host">
    <RecordPicker
      value={picked}
      table="creditor"
      displayKey="name"
      ariaLabel="选择债权人"
      placeholder="搜索债权人"
      onChange={(next) => {
        picked = Array.isArray(next) ? (next[0] ?? null) : next;
        pickedLog = picked ?? "cleared";
      }}
    />
  </div>
  <output data-testid="picker-result">{pickedLog}</output>
</div>

<style>
  div[data-testid="harness"] {
    padding: 2rem;
    display: flex;
    flex-direction: column;
    gap: 1.5rem;
    max-width: 30rem;
  }
</style>
