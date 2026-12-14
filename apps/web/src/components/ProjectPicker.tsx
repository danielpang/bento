import * as Menu from "@radix-ui/react-dropdown-menu";
import { DropdownMark } from "./DropdownMark.js";

/**
 * The project switcher in the topbar: labels the current project, marks the
 * active row, and offers creating one in the same menu. The menu behaviour is
 * Radix's.
 */
export function ProjectPicker({
  projects,
  projectId,
  onSelect,
  onNewProject,
  onOpenProject,
}: {
  projects: { id: string; name: string }[];
  projectId: string | null;
  onSelect: (id: string) => void;
  onNewProject: () => void;
  onOpenProject?: (id: string) => void;
}) {
  const current = projects.find((project) => project.id === projectId);

  return (
    <Menu.Root>
      <div className="picker">
        <Menu.Trigger className="picker-trigger">
          <span className="picker-labels">
            <span className="picker-kicker">Project</span>
            <span className="picker-current">{current?.name ?? "Choose a project"}</span>
          </span>
          <DropdownMark />
        </Menu.Trigger>

        {/* Anchored to the trigger by Radix, so positioning does not depend on
            the topbar's overflow. */}
        <Menu.Portal>
          <Menu.Content className="picker-menu" align="start" sideOffset={6} data-portal-layer="">
            <Menu.RadioGroup
              className="picker-group"
              value={projectId ?? ""}
              onValueChange={onSelect}
            >
              {projects.map((project) => (
                <Menu.RadioItem key={project.id} value={project.id} className="picker-item">
                  <span className="picker-tick" aria-hidden="true">
                    {project.id === projectId ? "✓" : ""}
                  </span>
                  <span className="picker-item-name">{project.name}</span>
                </Menu.RadioItem>
              ))}
            </Menu.RadioGroup>
            <Menu.Separator className="picker-sep" />
            {onOpenProject && projects.length > 0 && (
              <Menu.Sub>
                <Menu.SubTrigger className="picker-item picker-item-action">
                  <span className="picker-tick" aria-hidden="true">↗</span>
                  <span className="picker-item-name">Open project in new window</span>
                  <span aria-hidden="true">›</span>
                </Menu.SubTrigger>
                <Menu.Portal>
                  <Menu.SubContent className="picker-menu" sideOffset={6} data-portal-layer="" aria-label="Open project in new window">
                    <Menu.Group className="picker-group">
                      {projects.map(project => (
                        <Menu.Item key={project.id} className="picker-item" onSelect={() => onOpenProject(project.id)}>
                          <span className="picker-item-name">{project.name}</span>
                        </Menu.Item>
                      ))}
                    </Menu.Group>
                  </Menu.SubContent>
                </Menu.Portal>
              </Menu.Sub>
            )}
            <Menu.Item className="picker-item picker-item-action" onSelect={onNewProject}>
              <span className="picker-tick" aria-hidden="true">
                +
              </span>
              <span className="picker-item-name">New project</span>
            </Menu.Item>
          </Menu.Content>
        </Menu.Portal>
      </div>
    </Menu.Root>
  );
}
