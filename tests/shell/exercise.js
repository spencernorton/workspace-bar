import Gio from 'gi://Gio';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// Exercise real monitor groups, including the signal handlers bound by the
// swipe tracker before the extension was enabled.
async function exerciseMotion(bar, wm, mutter, {wait, expect}) {
    const preferences = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const controller = Main.wm._workspaceAnimation;
    const tracker = controller._swipeTracker;
    const manager = global.workspace_manager;
    wm.set_int('num-workspaces', 4);
    mutter.set_boolean('workspaces-only-on-primary', false);
    preferences.set_boolean('enable-animations', true);
    await wait(300);
    expect(St.Settings.get().enable_animations, 'Motion test needs animations enabled');
    const buttons = bar._box.get_children();
    expect(buttons.length === 4, 'Expected four workspaces for rapid switches');

    const highlightMatches = () => buttons.every((button, i) => {
        const selected = i === manager.get_active_workspace_index();
        return Boolean(button.child.style) === selected && Boolean(button._label.style) === selected;
    });
    const effectName = 'workspace-bar-motion-blur';
    const hasBlur = monitor => monitor._container.get_parent().get_effect(effectName) !== null;
    let clickBlur = false;
    let badFrames = 0;
    const refreshRates = new Set();
    const frameId = global.stage.connect('after-paint', (_stage, view) => {
        refreshRates.add(Math.round(view.get_refresh_rate()));
        if (controller._switchData?.inProgress)
            clickBlur ||= controller._switchData.monitors.some(hasBlur);
        if (!highlightMatches())
            badFrames++;
    });
    try {
        for (const index of [3, 1, 2, 0, 3, 0]) {
            buttons[index].emit('clicked', 1);
            await wait(45);
            expect(manager.get_active_workspace_index() === index && highlightMatches(),
                `Wrong selection during a rapid switch to workspace ${index + 1}`);
        }
        await wait(500);
        expect(!controller._switchData, 'The last rapid switch did not settle');
        expect(clickBlur, 'No painted click transition showed motion blur');

        tracker.emit('begin', Main.layoutManager.primaryIndex);
        const monitors = controller._switchData.monitors;
        for (const monitor of monitors) {
            const viewport = monitor._container.get_parent();
            const {width, height} = Main.layoutManager.monitors[monitor.index];
            const coversMonitor = viewport.width === width && viewport.height === height;
            expect(viewport.get_parent() === monitor && viewport.clip_to_allocation && coversMonitor,
                'Expected the slide to be clipped to the monitor');
        }
        let blurred = false;
        for (let step = 1; step <= 24; step++) {
            tracker.emit('update', step / 32);
            await wait(20);
            blurred ||= monitors.every(hasBlur);
        }
        expect(blurred, 'A moving swipe did not blur each participating monitor');
        expect(monitors.every(m => m._workspaceGroups.every(g => g.get_effect(effectName) === null)),
            'A workspace was captured separately from its monitor');
        await wait(250);
        expect(!monitors.some(hasBlur), 'A stationary swipe stayed blurred');
        tracker.emit('end', 120, 0);
        await wait(400);
        expect(!controller._switchData && manager.get_active_workspace_index() === 0,
            'A cancelled swipe changed the active workspace');
        expect(refreshRates.has(144), 'The 144 Hz monitor did not paint a frame');
        if (monitors.length > 1)
            expect(refreshRates.has(60), 'The 60 Hz monitor did not paint a frame');
        expect(badFrames === 0, `Highlight disagreed with selection in ${badFrames} painted frames`);
    } finally {
        global.stage.disconnect(frameId);
        preferences.set_boolean('enable-animations', false);
    }
}

export async function exercise(extension, {wait, expect, phase}) {
    expect(!St.Settings.get().enable_animations, 'Expected reduced motion for immediate switches');
    const mutter = new Gio.Settings({schema_id: 'org.gnome.mutter'});
    const wm = new Gio.Settings({schema_id: 'org.gnome.desktop.wm.preferences'});
    mutter.set_boolean('dynamic-workspaces', false);
    wm.set_int('num-workspaces', 2);
    wm.set_strv('workspace-names', [phase === 'initial' ? 'Runtime One' : 'Runtime Again', 'Runtime Two']);
    await wait(300);
    const bar = Main.panel.statusArea[extension.uuid];
    expect(bar === extension._bar && bar.get_parent(), 'The workspace bar was not attached to the panel');
    expect(!Main.panel.statusArea.activities?.visible, 'Activities remained visible beside the workspace bar');
    for (let i = 0; i < 50; i++) {
        const label = bar._box.get_children()[0]?._label.text;
        if (label === (phase === 'initial' ? 'Runtime One' : 'Runtime Again'))
            break;
        await wait(100);
    }
    const buttons = bar._box.get_children();
    expect(buttons.length === 2, `Expected two real workspace buttons, got ${buttons.length}`);
    expect(buttons[0]._label.text === (phase === 'initial' ? 'Runtime One' : 'Runtime Again'), `A real workspace-name change did not reach the label (${phase}, ${buttons[0]._label.text}, ${JSON.stringify(wm.get_strv('workspace-names'))})`);
    buttons[1].emit('clicked', 1);
    await wait(300);
    expect(global.workspace_manager.get_active_workspace_index() === 1, 'Clicking the second workspace button did not switch workspaces');
    buttons[0].emit('clicked', 1);
    await wait(300);
    expect(global.workspace_manager.get_active_workspace_index() === 0, 'Clicking the first workspace button did not switch back');
    if (phase === 'initial')
        await exerciseMotion(bar, wm, mutter, {wait, expect});
}

export async function disabled({expect, activitiesWasVisible}) {
    expect(Main.panel.statusArea.activities?.visible === activitiesWasVisible, 'Disabling did not restore Activities');
}
