// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardToolbar } from "./board-toolbar";

afterEach(() => {
  cleanup();
});

describe("BoardToolbar", () => {
  it("keeps the primary filters and metadata in separate compact groups", () => {
    const view = render(
      <BoardToolbar
        projects={[
          { id: "project-alpha", name: "Alpha" },
          { id: "project-beta", name: "Beta" },
        ]}
        projectId="project-beta"
        attentionOnly={true}
        query="claude"
        onProjectChange={vi.fn()}
        onAttentionToggle={vi.fn()}
        onQueryChange={vi.fn()}
        connectionState="connected"
        health="fresh"
        generatedAt={null}
        onRefresh={vi.fn()}
        refreshing={false}
      />,
    );

    const toolbar = view.container.querySelector(".kanban-toolbar");
    expect(toolbar).toBeTruthy();
    expect(toolbar?.querySelector(".kanban-toolbar__filters")).toBeTruthy();
    expect(toolbar?.querySelector(".kanban-toolbar__meta")).toBeTruthy();
    expect(view.getByRole("combobox", { name: "Project" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Needs attention" })).toBeTruthy();
    expect(view.getByRole("textbox", { name: "Search threads" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Refresh" })).toBeTruthy();
    expect(view.getByText("Connected")).toBeTruthy();
    expect(view.getByText("PR data fresh")).toBeTruthy();
    expect(view.getByText("Snapshot pending")).toBeTruthy();
    expect(view.getByText("Connected").getAttribute("data-state")).toBe("connected");
    expect(view.getByText("PR data fresh").getAttribute("data-health")).toBe("fresh");
  });

  it("shows the refresh state and live metadata copy", () => {
    const view = render(
      <BoardToolbar
        projects={[]}
        projectId=""
        attentionOnly={false}
        query=""
        onProjectChange={vi.fn()}
        onAttentionToggle={vi.fn()}
        onQueryChange={vi.fn()}
        connectionState="reconnecting"
        health="stale"
        generatedAt={1_726_476_000_000}
        onRefresh={vi.fn()}
        refreshing={true}
      />,
    );

    expect(view.getByText("Reconnecting")).toBeTruthy();
    expect(view.getByText("PR data stale")).toBeTruthy();
    expect(view.getByRole("button", { name: "Refreshing…" }).hasAttribute("disabled")).toBe(true);
    expect(view.getByText(/Snapshot updated/)).toBeTruthy();
  });
});
