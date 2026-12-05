// SPDX-FileCopyrightText: 2011 Erick Pérez Castellanos <erick.red@gmail.com>
// SPDX-FileCopyrightText: 2011 Giovanni Campagna <gcampagna@src.gnome.org>
// SPDX-FileCopyrightText: 2017 Florian Müllner <fmuellner@gnome.org>
// SPDX-FileCopyrightText: 2026 Spencer Norton
//
// SPDX-License-Identifier: GPL-2.0-or-later AND GPL-3.0-or-later

import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {
    accentPill,
    buildWorkspaceModel,
    motionBlurDistance,
    workspaceAccessibleName,
} from './model.js';
import {WorkspacesMenu} from './workspacesMenu.js';

// The names of empty workspaces other than the active one are drawn at 65%
// opacity. Only the name: the focus ring and the hover stay at full strength.
const EMPTY_OPACITY = 166;

// Keep GNOME's slide and give it a short acceleration before it eases to rest.
const WORKSPACE_ANIMATION_DURATION = 360;
const WORKSPACE_BEZIER_P1 = new Graphene.Point({x: 0.28, y: 0.08});
const WORKSPACE_BEZIER_P2 = new Graphene.Point({x: 0.20, y: 1.0});
// A display can paint several frames between touchpad position updates.
const SWIPE_IDLE_MS = 40;
// Sample GPU completion at most once every 8 ms across all moving monitors.
const GPU_SAMPLE_US = 8000;

class WorkspaceButton extends St.Button {
    static {
        GObject.registerClass(this);
    }

    constructor() {
        const label = new St.Label();
        super({
            style_class: 'workspace-bar-button',
            accessible_role: Atk.Role.PUSH_BUTTON,
            can_focus: true,
            track_hover: true,
            child: new St.Bin({
                style_class: 'workspace-bar-pill',
                y_align: Clutter.ActorAlign.CENTER,
                child: label,
            }),
        });
        this._label = label;
    }

    sync(state, pillBgStyle, pillFgStyle) {
        if (this._label.text !== state.label)
            this._label.text = state.label;
        this.accessible_name = workspaceAccessibleName(state);
        this.visible = state.visible;

        // Selection belongs to the workspace manager. Neither a passing
        // workspace nor a cancelled animation can repaint another name.
        const background = state.active ? pillBgStyle : null;
        const foreground = state.active ? pillFgStyle : null;
        if (this.child.style !== background)
            this.child.style = background;
        if (this._label.style !== foreground)
            this._label.style = foreground;
        this._label.opacity = state.empty && !state.active ? EMPTY_OPACITY : 255;
    }
}

class WorkspaceBar extends PanelMenu.Button {
    static {
        GObject.registerClass(this);
    }

    constructor() {
        super(0.5, 'Workspace Bar', true);

        // Clicks, hover and keyboard focus belong to the workspace buttons.
        // Keeping this container non-reactive also keeps PanelMenu.Button's
        // primary-click menu gesture from taking their clicks: the menu opens
        // on a secondary click, or the menu key on a focused button.
        this.set({
            reactive: false,
            can_focus: false,
            track_hover: false,
            accessible_role: Atk.Role.TOOL_BAR,
        });
        this._wmSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.wm.preferences'});
        this._mutterSettings = new Gio.Settings({schema_id: 'org.gnome.mutter'});
        this.add_style_class_name('workspace-bar');
        this.setMenu(new WorkspacesMenu(this, this._wmSettings));

        this._box = new St.BoxLayout({reactive: true});
        this._box.connect('button-press-event', (_actor, event) => {
            if (event.get_button() !== Clutter.BUTTON_SECONDARY)
                return Clutter.EVENT_PROPAGATE;
            this.menu.toggle();
            return Clutter.EVENT_STOP;
        });
        this.add_child(this._box);

        this._wmSettings.connectObject(
            'changed::workspace-names', () => this._sync(), this);
        this._mutterSettings.connectObject(
            'changed::dynamic-workspaces', () => this._sync(), this);
        global.workspace_manager.connectObject(
            'notify::n-workspaces', () => this._rebuild(),
            'workspace-switched', () => this._sync(),
            this);
        St.ThemeContext.get_for_stage(global.stage).connectObject(
            'changed', () => this._sync(), this);

        // Scrolling anywhere on the top bar switches workspace.
        Main.panel.connectObject('scroll-event',
            (_actor, event) => Main.wm.handleWorkspaceScroll(event), this);

        this._rebuild();
    }

    _rebuild() {
        this._box.destroy_all_children();

        const manager = global.workspace_manager;
        for (let index = 0; index < manager.n_workspaces; index++) {
            const button = new WorkspaceButton();
            button.connect('clicked', () => manager.get_workspace_by_index(index)
                ?.activate(global.get_current_time()));
            button.connect('popup-menu', () => this.menu.open());
            manager.get_workspace_by_index(index).connectObject(
                'window-added', () => this._sync(),
                'window-removed', () => this._sync(),
                button);
            this._box.add_child(button);
        }
        this._sync();
    }

    _sync() {
        const manager = global.workspace_manager;
        const buttons = this._box.get_children();
        // Part-way through adding or removing a workspace the counts differ;
        // the rebuild on notify::n-workspaces follows.
        if (buttons.length !== manager.n_workspaces)
            return;

        const activeIndex = manager.get_active_workspace_index();

        const model = buildWorkspaceModel({
            count: buttons.length,
            activeIndex,
            names: this._wmSettings.get_strv('workspace-names'),
            occupied: buttons.map((_, index) => manager.get_workspace_by_index(index)
                .list_windows()
                .some(window => !window.skip_taskbar && !window.is_on_all_workspaces())),
            dynamic: this._mutterSettings.get_boolean('dynamic-workspaces'),
        });

        const [accent] = St.ThemeContext.get_for_stage(global.stage).get_accent_color();
        const {background, foreground} = accentPill(accent);
        const pillBgStyle = `background-color: rgb(${background});`;
        const pillFgStyle = `color: rgb(${foreground});`;

        buttons.forEach((button, index) =>
            button.sync(model[index], pillBgStyle, pillFgStyle));
    }
}

const WorkspaceMotionBlur = GObject.registerClass(
class WorkspaceMotionBlur extends Shell.GLSLEffect {
    _init() {
        super._init();
        this._offset = this.get_uniform_location('sampleOffset');
    }

    vfunc_build_pipeline() {
        this.add_glsl_snippet(Cogl.SnippetHook.FRAGMENT, 'uniform vec2 sampleOffset;', `
            vec2 uv = cogl_tex_coord_in[0].st;
            vec4 colour = vec4(0.0);
            // Approximate each pair of exposure samples with one texture
            // lookup at its weighted centre, retaining the pair's weight.
            for (int pair = 0; pair < 6; pair++) {
                float first = 2.0 * float(pair);
                float firstWeight = 12.0 - first;
                float pairWeight = 2.0 * firstWeight - 1.0;
                float centre = first + (firstWeight - 1.0) / pairWeight;
                vec2 tap = clamp(uv + centre * sampleOffset, 0.0, 1.0);
                colour += pairWeight * texture2D(cogl_sampler0, tap);
            }
            cogl_color_out = cogl_color_in * colour / 78.0;
        `, true);
    }

    setTrail(x, y) {
        if (x === this._lastX && y === this._lastY)
            return;
        this._lastX = x;
        this._lastY = y;
        // The twelve sample positions span eleven intervals along the trail.
        this.set_uniform_float(this._offset, 2, [x / 11, y / 11]);
        this.queue_repaint();
    }
});

function createBlurBudget() {
    const context = global.stage.context.get_backend().get_cogl_context();
    const fence = new GLib.PollFD({fd: -1, events: GLib.IOCondition.IN});
    let nextCheck = 0;
    let ready = false;

    function closeFence() {
        if (fence.fd >= 0) {
            GLib.close(fence.fd);
            fence.fd = -1;
        }
    }

    function allowsBlur(now) {
        if (now < nextCheck)
            return ready;

        // A frame can be submitted on time while the GPU is still several
        // frames behind. Poll the previous submission without waiting. Once
        // it misses this budget, let Shell finish the switch at native cost.
        if (fence.fd >= 0) {
            ready = GLib.poll(fence, 1, 0) > 0 && (fence.revents & GLib.IOCondition.IN) !== 0;
            closeFence();
            if (!ready) {
                nextCheck = Infinity;
                return false;
            }
        }

        fence.fd = context.get_latest_sync_fd();
        if (fence.fd < 0) {
            // Renderers without sync FDs use the regular frame-clock blur.
            ready = true;
            nextCheck = Infinity;
        } else {
            nextCheck = now + GPU_SAMPLE_US;
        }
        return ready;
    }

    return {allowsBlur, closeFence};
}

function trackMonitorMotion(monitor, bar, tracks, budget) {
    const vertical = global.workspace_manager.layout_rows === -1;
    const axis = vertical ? 'y' : 'x';
    const settings = St.Settings.get();
    const container = monitor._container;
    const {width, height} = Main.layoutManager.monitors[monitor.index];
    // Capture just the visible slide in one full-resolution texture. A live
    // window can invalidate its workspace on every video frame. Redirecting
    // each workspace separately also paints the parts already off screen.
    const viewport = new Clutter.Actor({width, height, clip_to_allocation: true});
    monitor.insert_child_below(viewport, container);
    monitor.remove_child(container);
    viewport.add_child(container);

    const timeline = new Clutter.Timeline({actor: monitor, duration: 1000, repeat_count: -1});
    let effect = null;
    let lastPosition = null;
    let lastMove = 0;
    let trail = 0;

    // Use the elapsed time between position changes. Repeated frames on a
    // fast display have no new input to contribute to the velocity estimate.
    timeline.connectObject('new-frame', () => {
        const position = container[axis];
        const now = GLib.get_monotonic_time();
        const allowBlur = budget.allowsBlur(now);
        const elapsedMs = (now - lastMove) / 1000;
        if (position === lastPosition) {
            if (allowBlur && trail && settings.enable_animations && elapsedMs < SWIPE_IDLE_MS)
                return;
            timeline.stop();
            if (!trail)
                return;
            trail = 0;
        } else {
            trail = lastPosition !== null && settings.enable_animations
                ? motionBlurDistance(position - lastPosition, elapsedMs) : 0;
            lastPosition = position;
            lastMove = now;
        }

        if (allowBlur && trail) {
            if (!effect) {
                effect = new WorkspaceMotionBlur();
                viewport.add_effect_with_name('workspace-bar-motion-blur', effect);
            }
            effect.setTrail(vertical ? 0 : trail / width, vertical ? trail / height : 0);
        } else if (effect) {
            viewport.remove_effect(effect);
            effect = null;
        }
    }, monitor);

    monitor.connectObject(
        'notify::progress', () => {
            if (!timeline.is_playing())
                timeline.start();
        },
        'destroy', () => {
            timeline.stop();
            tracks.delete(monitor);
        }, bar);

    // GNOME destroys the whole monitor group at the end of a switch. If
    // disabled mid-gesture, put the container back below the sticky windows.
    tracks.set(monitor, () => {
        monitor.disconnectObject(bar);
        timeline.disconnectObject(monitor);
        timeline.stop();
        viewport.remove_child(container);
        monitor.insert_child_below(container, viewport);
        viewport.destroy();
    });
}

function installWorkspaceAnimationHook(bar) {
    const controller = Main.wm?._workspaceAnimation;
    if (!controller || typeof controller.animateSwitch !== 'function' ||
        typeof controller._prepareWorkspaceSwitch !== 'function')
        return null;

    const prepare = controller._prepareWorkspaceSwitch;
    const animate = controller.animateSwitch;
    const tracks = new Map();
    let budget = null;
    // Keyboard, click, wheel and the already-bound swipe tracker all call
    // this method once the Shell knows which monitors will actually move.
    controller._prepareWorkspaceSwitch = function (...args) {
        const previous = this._switchData;
        const result = prepare.apply(this, args);
        const monitors = this._switchData?.monitors;
        if (previous || !monitors)
            return result;

        // The primary group's completion destroys every monitor. Start it
        // last so even a zero-duration switch can finish synchronously.
        const primary = monitors.findIndex(group => group.index === Main.layoutManager.primaryIndex);
        if (primary >= 0 && primary < monitors.length - 1)
            monitors.push(monitors.splice(primary, 1)[0]);

        if (monitors.length && St.Settings.get().enable_animations) {
            budget = createBlurBudget();
            monitors[0].connectObject('destroy', budget.closeFence, bar);
            for (const monitor of monitors)
                trackMonitorMotion(monitor, bar, tracks, budget);
        }
        return result;
    };

    controller.animateSwitch = function (...args) {
        const result = animate.apply(this, args);
        // A synchronous switch has already destroyed the monitor groups.
        for (const monitor of this._switchData?.monitors ?? []) {
            const transition = monitor.get_transition('progress');
            if (transition) {
                transition.set_duration(Math.round(
                    WORKSPACE_ANIMATION_DURATION * St.Settings.get().slow_down_factor));
                transition.set_cubic_bezier_progress(WORKSPACE_BEZIER_P1, WORKSPACE_BEZIER_P2);
            }
        }
        return result;
    };

    return () => {
        controller.animateSwitch = animate;
        controller._prepareWorkspaceSwitch = prepare;
        budget?.closeFence();
        for (const stop of tracks.values())
            stop();
        tracks.clear();
    };
}

export default class WorkspaceBarExtension extends Extension {
    enable() {
        // A pending extension-order reload can resume after the user opted out.
        if (this._bar || Main.extensionManager.lookup(this.uuid)?.enabled === false)
            return;
        this._bar = new WorkspaceBar();
        Main.panel.addToStatusArea(this.uuid, this._bar, 0, 'left');

        this._restoreAnimationHook = installWorkspaceAnimationHook(this._bar);

        // The bar takes the place of the Activities button. Hide the button
        // itself, not its container: the panel shows every container again
        // on each session-mode change, such as unlocking the screen.
        const activities = Main.panel.statusArea.activities;
        this._hiddenActivities = activities?.visible ? activities : null;
        this._hiddenActivities?.hide();
    }

    disable() {
        const bar = this._bar;
        const restoreAnimationHook = this._restoreAnimationHook;
        const activities = this._hiddenActivities;
        this._bar = null;
        this._restoreAnimationHook = null;
        this._hiddenActivities = null;

        restoreAnimationHook?.();
        if (activities && Main.panel.statusArea.activities === activities)
            activities.show();
        bar?.destroy();
    }
}
