import * as Menu from "@radix-ui/react-dropdown-menu";
import { DropdownMark } from "./DropdownMark.js";

/**
 * One entry in the console's navigation: it opens a panel or goes to an
 * address. Data rather than markup, so the topbar's row and the hamburger's
 * menu render one list.
 */
export type NavAction =
  // `current` belongs to the address entries alone: only the anchor
  // renderings emit aria-current.
  | { id: string; label: string; onSelect: () => void; href?: never; current?: never; external?: never }
  | { id: string; label: string; href: string; onSelect?: never; current?: boolean; external?: boolean };

export function ConfigureMenu({ actions }: { actions: NavAction[] }) {
  return <Menu.Root>
    <Menu.Trigger className="btn btn-ghost configure-trigger">
      Configure
      <DropdownMark />
    </Menu.Trigger>
    <Menu.Portal>
      <Menu.Content className="picker-menu" align="start" sideOffset={6} data-portal-layer="">
        {actions.map((action) => <Menu.Item key={action.id} className="picker-item" onSelect={action.onSelect}>{action.label}</Menu.Item>)}
      </Menu.Content>
    </Menu.Portal>
  </Menu.Root>;
}

/** Below 720px the topbar's row collapses to this Radix menu. */
export function NavMenu({ actions }: { actions: NavAction[] }) {
  return (
    <Menu.Root>
      <Menu.Trigger className="btn btn-ghost nav-menu-trigger" aria-label="Menu" title="Menu">
        <BurgerMark />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content className="picker-menu nav-menu" align="end" sideOffset={6} data-portal-layer="">
          {actions.map((action) =>
            action.href === undefined ? (
              <Menu.Item key={action.id} className="picker-item" onSelect={action.onSelect}>
                <span className="picker-item-name">{action.label}</span>
              </Menu.Item>
            ) : (
              /*
               * asChild, so the entry is a real anchor: status bar address,
               * new tab on modifier click, "copy link".
               */
              <Menu.Item key={action.id} className="picker-item" asChild>
                <a
                  href={action.href}
                  target={action.external ? "_blank" : undefined}
                  rel={action.external ? "noreferrer" : undefined}
                  aria-current={action.current ? "page" : undefined}
                >
                  <span className="picker-item-name">{action.label}</span>
                </a>
              </Menu.Item>
            ),
          )}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

/** Drawn, not U+2261 or U+2630, whose size differs per font. */
function BurgerMark() {
  return (
    <svg viewBox="0 0 16 16" width="17" height="17" fill="currentColor" aria-hidden="true" focusable="false">
      <rect x="1.5" y="3.4" width="13" height="1.7" rx="0.85" />
      <rect x="1.5" y="7.15" width="13" height="1.7" rx="0.85" />
      <rect x="1.5" y="10.9" width="13" height="1.7" rx="0.85" />
    </svg>
  );
}
