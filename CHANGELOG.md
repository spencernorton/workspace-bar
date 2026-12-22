# Changelog

All notable changes to Workspace Bar are documented here.

## Unreleased

- The package recommends `norvi-archive-keyring`, names NorviTech as its maintainer and links the repository under its current address.
- Games, video and regular windows share the full-distance 360 ms workspace scroll. The directional trail follows an 8 ms exposure up to 28 logical pixels and clears at rest.
- Wide trails reuse a GPU texture filtered along the direction of travel. Leading detail stays at native resolution. Quickly moving workspaces refresh changing contents about 30 times per second while their positions follow the display refresh rate.
- The compositor prepares empty render targets between switches and releases them when displays change, animations turn off, or the system signals memory pressure.
- Reversals pick up each monitor’s visible position. The monitors use a common animation clock when Shell owns their timing.
- The top bar highlights the selected workspace immediately, including when skipping workspaces, changing direction mid-switch, or reordering the active workspace in the overview.
- A switch no longer draws the desktop hidden underneath it. With blurred, translucent windows that halves the work per frame, and the glass of the arriving workspace keeps its colour instead of darkening until the slide ends.
- Each monitor places the slide by its own refreshes rather than in whole milliseconds on another monitor's clock, so the motion is even at 120 Hz, 240 Hz and on displays of different rates. The end of a touchpad swipe is too.
- Workspaces with changing contents take turns refreshing them instead of sharing one slow frame. One that is mostly off the display refreshes about 30 times per second.
- GNOME Shell's memory clean-up, which can freeze a busy desktop for a tenth of a second, waits for a slide to end. Waiting leaves the processor idle and stops with the last display's slide.
- Workspaces slide edge to edge, without GNOME's grey bar between them.
- At fractional scales the motion blur renders at the display's own resolution. At 125% that is 40% of the pixels it used before.
- On high-refresh displays the blur stays steady between touchpad updates. Constant-speed travel reuses the current shader settings on each monitor.

## 1.0.5 — 2026-11-27

- Crossfade active and inactive workspace labels via GPU opacity on stacked `St.Label` actors during workspace switches, eliminating per-frame CSS re-parsing.
- Delegate `animateSwitch` to GNOME Shell's own implementation and retune only its duration and cubic-bezier progress curve.
- Remove redundant `global.display::restacked` sync triggers, listen for stage key-focus only while editing a label, share `org.gnome.desktop.wm.preferences`, and build the workspaces menu lazily on first open.

## 1.0.4 — 2026-11-27

- Workspace Bar can be disabled and enabled repeatedly while GNOME reloads other extensions. It restores the Activities button only if it hid that same button.
- Switching workspaces with animations disabled completes cleanly, including on multiple monitors.

## 1.0.3 — 2026-10-16

- Workspace switching is one rigid 360 ms slide with a gentle ease-out, replacing the 195 ms whip-pan and its per-window speed-stretch: windows and wallpaper now travel together, undistorted, so the next workspace reads as already open beside the current one.
- The active pill rides the desktop's own switch progress — on keyboard, click, wheel and touchpad gesture switches alike — gliding between the buttons and fading each name's colour as it passes, instead of streaking on its own timing after the switch. Interrupted or cancelled switches carry it back from where it is.

## 1.0.2 — 2026-10-14

- Switching workspaces animates the active top-bar pill and a trailing wake streak across from the previous button into the new one with directional speed-stretch, while keeping workspace names stationary and crisp.
- Desktop workspace transitions use a 195 ms whip-pan cubic-bezier curve with per-window directional speed-stretch, perpendicular compression, and depth-scaled velocity lag without triggering offscreen flatten FBOs or wallpaper overlap.

## 1.0.1 — 2026-10-05

- The active workspace's pill is as tall as its name, so the top bar shows above and below it, instead of filling the whole height of the top bar. Clicking anywhere in the top bar's height still switches workspace.
- Workspace names are bold. At the regular weight of Ubuntu's top bar they were thin and hard to read over a translucent top bar.
- The pill's corners are 4 px, down from 8 px, to suit its height.

## 1.0.0 — 2026-09-30

The first public release.

- A named button for every workspace in the top bar, in place of the Activities button. Workspaces with windows on them are bright and empty ones dimmed; a workspace without a name shows as "Workspace N".
- Click a button to switch workspace, or scroll anywhere on the top bar.
- Right-click the bar, or press the Menu key on a button, to rename a workspace. The name goes to GNOME's workspace-names setting, and only the workspace you renamed changes.
- The active workspace follows the accent colour, and its name keeps at least 7:1 contrast as drawn.
- With dynamic workspaces, the empty workspace at the end has a button only while it is the active one.
- The UUID is `workspace-bar@spencercnorton.github.io`.
