import { definePluginApp } from "@get-bb/plugin-sdk/app";
import "./app.css";
import { KanbanPanel } from "./src/components/kanban-panel";
import { useBoard } from "./src/hooks/use-board";

export function AttentionCount() {
  const { snapshot } = useBoard({ attentionOnly: true });
  const count = snapshot?.cards.length ?? null;

  return (
    <span
      aria-label="Attention count"
      className="inline-flex min-w-6 items-center justify-center rounded-full border border-border bg-muted/40 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground"
    >
      {count ?? "–"}
    </span>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "board",
    title: "Kanban",
    icon: "Columns",
    path: "board",
    component: KanbanPanel,
    experimental_sidebarAccessory: AttentionCount,
  });
});
