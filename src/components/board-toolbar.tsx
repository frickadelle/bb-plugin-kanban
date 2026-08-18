import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import type { DataHealth } from "../domain";

interface BoardToolbarProps {
  projects: Array<{ id: string; name: string }>;
  projectId: string;
  attentionOnly: boolean;
  query: string;
  onProjectChange: (projectId: string) => void;
  onAttentionToggle: () => void;
  onQueryChange: (query: string) => void;
  connectionState: "connecting" | "connected" | "reconnecting";
  health: DataHealth;
  generatedAt: number | null;
  onRefresh: () => void;
  refreshing: boolean;
}

function formatConnectionState(state: BoardToolbarProps["connectionState"]) {
  switch (state) {
    case "connecting":
      return "Connecting";
    case "reconnecting":
      return "Reconnecting";
    default:
      return "Connected";
  }
}

function formatHealthCopy(health: DataHealth) {
  switch (health) {
    case "stale":
      return "PR data stale";
    case "unavailable":
      return "PR data degraded";
    default:
      return "PR data fresh";
  }
}

export function BoardToolbar({
  projects,
  projectId,
  attentionOnly,
  query,
  onProjectChange,
  onAttentionToggle,
  onQueryChange,
  connectionState,
  health,
  generatedAt,
  onRefresh,
  refreshing,
}: BoardToolbarProps) {
  return (
    <header className="kanban-toolbar">
      <div className="kanban-toolbar__filters">
        <label className="kanban-toolbar__field">
          <span className="kanban-toolbar__label">Project</span>
          <select
            aria-label="Project"
            className="kanban-select"
            value={projectId}
            onChange={(event) => onProjectChange(event.target.value)}
          >
            <option value="">All projects</option>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </label>
        <Button
          type="button"
          variant={attentionOnly ? "secondary" : "outline"}
          size="sm"
          className="kanban-toolbar__filter-button"
          aria-pressed={attentionOnly}
          onClick={onAttentionToggle}
        >
          Needs attention
        </Button>
        <label className="kanban-toolbar__field kanban-toolbar__field--search">
          <span className="kanban-toolbar__label">Search threads</span>
          <Input
            aria-label="Search threads"
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder="Search title, project, or provider"
          />
        </label>
      </div>
      <div className="kanban-toolbar__meta">
        <span className="kanban-toolbar__badge" data-state={connectionState}>
          {formatConnectionState(connectionState)}
        </span>
        <span className="kanban-toolbar__badge" data-health={health}>
          {formatHealthCopy(health)}
        </span>
        <span className="kanban-toolbar__timestamp">
          {generatedAt === null ? "Snapshot pending" : `Snapshot updated ${new Date(generatedAt).toLocaleTimeString()}`}
        </span>
        <Button type="button" variant="ghost" size="sm" disabled={refreshing} onClick={onRefresh}>
          {refreshing ? "Refreshing…" : "Refresh"}
        </Button>
      </div>
    </header>
  );
}
