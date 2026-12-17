// Prompt Enhancer — window part for OpenCode Desktop (Rune / Psychoscript GUI API).
//
// Profiles, instructions, preview and the searchable model picker live in the plugin store.
// The composer pill and the "Prompt Enhancer: Enhance draft" command rewrite the current
// draft through the local server's experimental generate/text endpoint. The model's API key
// never reaches the window half.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const DEFAULT_INSTRUCTIONS = `Rewrite the prompt for a coding assistant so it is clear, specific, and easy to act on.

Return only the rewritten prompt. Do not add a preface, labels, quotes, or a code fence.

Rules:
- Preserve the author's intent, language, and every concrete requirement.
- Remove filler, repetition, and vague phrasing. Do not invent requirements, files, or facts.
- Make the goal, relevant context, constraints, and expected outcome explicit.
- If the request is ambiguous, state a reasonable assumption briefly instead of asking a question.
- Keep code, commands, paths, URLs, and @mentions exactly as written.`;

const DEFAULT_PROFILE_ID = "default";

function newProfileID() {
    return `profile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function defaultProfile() {
    return { id: DEFAULT_PROFILE_ID, name: "Default", instructions: DEFAULT_INSTRUCTIONS };
}

function defaults() {
    return {
        enabled: true,
        preview: true,
        activeProfileID: DEFAULT_PROFILE_ID,
        profiles: [defaultProfile()],
    };
}

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function profileID(value, fallback) {
    return typeof value === "string" && value.trim() ? value : fallback;
}

function readProfile(value, index) {
    if (!value || typeof value !== "object") return undefined;
    const profile = value;

    return {
        id: profileID(profile.id, `profile-${index + 1}`),
        name:
            typeof profile.name === "string" && profile.name.trim()
                ? profile.name
                : index === 0
                  ? "Default"
                  : `Profile ${index + 1}`,
        agent: typeof profile.agent === "string" && profile.agent ? profile.agent : undefined,
        providerID: typeof profile.providerID === "string" && profile.providerID ? profile.providerID : undefined,
        modelID: typeof profile.modelID === "string" && profile.modelID ? profile.modelID : undefined,
        instructions:
            typeof profile.instructions === "string" && profile.instructions.trim()
                ? profile.instructions
                : DEFAULT_INSTRUCTIONS,
    };
}

function normalizeSettings(value) {
    const base = defaults();
    if (!value || typeof value !== "object") return base;

    let profiles = [];
    if (Array.isArray(value.profiles)) {
        profiles = value.profiles
            .map((profile, index) => readProfile(profile, index))
            .filter((profile) => !!profile);
    }

    // v1 stored a single model and instruction set at the top level.
    if (!profiles.length) {
        const migrated = readProfile(
            {
                id: DEFAULT_PROFILE_ID,
                name: "Default",
                providerID: value.providerID,
                modelID: value.modelID,
                instructions: value.instructions,
            },
            0
        );
        if (migrated) profiles.push(migrated);
    }

    if (!profiles.length) return base;

    const seen = new Set();
    profiles.forEach((profile, index) => {
        if (seen.has(profile.id)) profile.id = `${profile.id}-${index + 1}`;
        seen.add(profile.id);
    });

    const active = profiles.find((profile) => profile.id === value.activeProfileID);
    return {
        enabled: typeof value.enabled === "boolean" ? value.enabled : base.enabled,
        preview: typeof value.preview === "boolean" ? value.preview : base.preview,
        activeProfileID: active ? active.id : profiles[0].id,
        profiles,
    };
}

function activeProfileOf(settings) {
    return (
        settings.profiles.find((profile) => profile.id === settings.activeProfileID) ||
        settings.profiles[0] ||
        defaultProfile()
    );
}

function isEnhanceableText(text) {
    const trimmed = String(text || "").trim();
    return trimmed.length > 0 && !trimmed.startsWith("/");
}

function buildEnhancementPrompt(text, instructions, agentContext) {
    const agent = agentContext && agentContext.trim();

    return `${agent ? `${agent}\n\n` : ""}${instructions}

Original prompt:
"""
${text}
"""`;
}

// Models occasionally wrap a rewrite in a fence or quotes despite the instruction.
function cleanEnhancedText(raw) {
    let text = String(raw || "").trim();

    const fenced = text.match(/^```(?:[^\n]*)\n([\s\S]*?)\n?```$/);
    if (fenced) text = (fenced[1] || text).trim();

    if (
        text.length >= 2 &&
        ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) &&
        !text.slice(1, -1).includes(text[0])
    ) {
        text = text.slice(1, -1).trim();
    }

    return text;
}

function uniqueProfileName(profiles, base) {
    if (!profiles.some((profile) => profile.name === base)) return base;

    let index = 2;
    while (profiles.some((profile) => profile.name === `${base} ${index}`)) index += 1;
    return `${base} ${index}`;
}

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Composer = ctx.GetService("Composer");
    const Models = ctx.GetService("Models");
    const Popover = ctx.GetService("Popover");
    const Dialog = ctx.GetService("Dialog");
    const Server = ctx.GetService("Server");
    const Sessions = ctx.GetService("Sessions");
    const Store = ctx.GetService("Store");
    const Layout = ctx.GetService("Layout");
    const Toast = ctx.GetService("Toast");
    const Theme = ctx.GetService("Theme");
    const System = ctx.GetService("System");

    const settingsStore = Store.Value("settings", defaults());
    const changed = ctx.CreateSignal();

    const nameEditor = ctx.CreateEditor("");
    const instructionsEditor = ctx.CreateEditor("");
    const modelSearch = ctx.CreateEditor("");

    let syncing = false;
    let syncedProfileID = "";
    let busy = false;
    let preview = null;
    let agents = [];
    let agentsLoadedAt = 0;

    function settings() {
        return normalizeSettings(settingsStore.Get());
    }

    function persist(next) {
        settingsStore.Set(normalizeSettings(next));
        changed.Fire();
    }

    function updateSettings(patch) {
        persist({ ...settings(), ...patch });
    }

    function updateProfile(id, patch) {
        const current = settings();
        const profiles = current.profiles.map((profile) =>
            profile.id === id ? { ...profile, ...patch } : profile
        );
        persist({ ...current, profiles });
    }

    function activeProfile() {
        return activeProfileOf(settings());
    }

    function syncEditors(force) {
        const profile = activeProfile();
        if (!force && syncedProfileID === profile.id) return;

        syncing = true;
        if (nameEditor.Text() !== profile.name) nameEditor.SetText(profile.name);
        if (instructionsEditor.Text() !== profile.instructions) instructionsEditor.SetText(profile.instructions);
        if (force) modelSearch.SetText("");
        syncing = false;
        syncedProfileID = profile.id;
    }

    nameEditor.Changed.Connect((text) => {
        if (syncing) return;
        updateProfile(activeProfile().id, { name: text });
    });

    instructionsEditor.Changed.Connect((text) => {
        if (syncing) return;
        updateProfile(activeProfile().id, { instructions: text });
    });

    modelSearch.Changed.Connect(() => {
        if (!syncing) changed.Fire();
    });

    function addProfile() {
        const current = settings();
        const profile = {
            id: newProfileID(),
            name: uniqueProfileName(current.profiles, "New profile"),
            instructions: DEFAULT_INSTRUCTIONS,
        };
        persist({
            ...current,
            activeProfileID: profile.id,
            profiles: [...current.profiles, profile],
        });
        syncEditors(true);
    }

    function duplicateProfile() {
        const current = settings();
        const source = activeProfileOf(current);
        const copy = {
            ...clone(source),
            id: newProfileID(),
            name: uniqueProfileName(current.profiles, `${source.name || "Profile"} copy`),
        };
        persist({
            ...current,
            activeProfileID: copy.id,
            profiles: [...current.profiles, copy],
        });
        syncEditors(true);
    }

    function deleteProfile() {
        const current = settings();
        if (current.profiles.length <= 1) return;
        const id = activeProfileOf(current).id;
        const profiles = current.profiles.filter((profile) => profile.id !== id);
        if (!profiles.length) return;
        persist({ ...current, activeProfileID: profiles[0].id, profiles });
        syncEditors(true);
    }

    function resetSettings() {
        persist(defaults());
        syncEditors(true);
    }

    function loadAgents() {
        const directory = Composer.Active() ? Composer.Directory() : Sessions.Routed() && Sessions.Routed().directory;
        if (!directory) return Promise.resolve();
        const path = `/api/agent?location%5Bdirectory%5D=${Server.EncodeUri(directory)}`;
        return Server.RequestAsync("GET", path)
            .then((res) => {
                const list = res && res.ok && res.json ? res.json.data : null;
                if (!Array.isArray(list)) return;

                agents = list
                    .filter((agent) => agent && agent.hidden !== true && typeof agent.id === "string")
                    .map((agent) => ({
                        id: agent.id,
                        name: agent.name || agent.id,
                        description: typeof agent.description === "string" ? agent.description : "",
                        system: typeof agent.system === "string" ? agent.system : "",
                        instructions: agent.instructions,
                    }));
                agentsLoadedAt = System.Now();
                changed.Fire();
            })
            .catch(() => {});
    }

    function agentContext(agent) {
        if (!agent) return "";
        const parts = [];
        if (agent.system) parts.push(agent.system);
        if (typeof agent.instructions === "string" && agent.instructions) {
            parts.push(agent.instructions);
        } else if (agent.instructions && typeof agent.instructions === "object") {
            if (agent.instructions.selected) parts.push(agent.instructions.selected);
            else if (agent.instructions.unselected) parts.push(agent.instructions.unselected);
        }
        if (agent.description) parts.push(`Agent purpose: ${agent.description}`);
        return parts.join("\n\n");
    }

    function modelLabel(profile, entries) {
        if (!profile.providerID || !profile.modelID) return "Current composer model";
        const found = entries.find(
            (entry) => entry.providerID === profile.providerID && entry.modelID === profile.modelID
        );
        return found ? found.label : `${profile.providerID} · ${profile.modelID}`;
    }

    function modelOptions() {
        let list = [];
        try {
            list = Models.List() || [];
        } catch {
            list = [];
        }

        const options = [
            {
                id: "__current__",
                label: "Current composer model",
                providerID: undefined,
                modelID: undefined,
            },
        ];

        for (const model of list) {
            if (!model || !model.providerId || !model.modelId) continue;
            const provider = model.providerName ? `${model.providerName}` : model.providerId;
            options.push({
                id: `${model.providerId}:${model.modelId}`,
                label: `${provider} · ${model.name || model.modelId}`,
                providerID: model.providerId,
                modelID: model.modelId,
            });
        }

        return options;
    }

    function applyEnhanced(enhanced) {
        Composer.SetText(enhanced);
        Composer.Focus();
        Toast.Success("Prompt enhanced", "Draft updated. Press Enter to send.");
    }

    async function enhanceDraft() {
        if (busy || !Composer.Active()) return;

        const text = Composer.Text();
        if (!isEnhanceableText(text)) {
            if (!String(text || "").trim()) Toast.Info("Nothing to enhance", "Write a prompt first.");
            else Toast.Info("Slash commands and shell input are sent unchanged");
            return;
        }

        const current = settings();
        const profile = activeProfileOf(current);

        if (profile.agent && System.Now() - agentsLoadedAt > 30_000) {
            await loadAgents();
        }

        const composerModel = Composer.Model();
        let model;
        if (profile.providerID && profile.modelID) {
            model = { providerID: profile.providerID, id: profile.modelID };
        } else if (composerModel) {
            model = { providerID: composerModel.providerId, id: composerModel.modelId };
        }

        const agent = profile.agent ? agents.find((entry) => entry.id === profile.agent) : undefined;
        const prompt = buildEnhancementPrompt(text, profile.instructions, agent ? agentContext(agent) : undefined);
        const directory = Composer.Directory() || (Sessions.Routed() && Sessions.Routed().directory) || "";
        const path = directory
            ? `/api/experimental/generate/text?location%5Bdirectory%5D=${Server.EncodeUri(directory)}`
            : "/api/experimental/generate/text";

        busy = true;
        changed.Fire();

        let enhanced;
        try {
            const res = await Server.RequestAsync("POST", path, {
                prompt,
                model,
            });
            if (!res || !res.ok || !res.json || !res.json.data || typeof res.json.data.text !== "string") {
                throw new Error((res && res.error) || "The model returned no text.");
            }
            enhanced = cleanEnhancedText(res.json.data.text);
        } catch (error) {
            Toast.Error("Prompt enhancement failed", error && error.message ? error.message : String(error));
            return;
        } finally {
            busy = false;
            changed.Fire();
        }

        if (!enhanced || enhanced === text.trim()) {
            Toast.Info("Prompt already looks good", "No changes were needed.");
            return;
        }

        if (settings().preview) {
            preview = {
                original: text,
                enhanced,
                pane: "enhanced",
                revision: (preview ? preview.revision : 0) + 1,
            };
            Dialog.Open("preview");
            changed.Fire();
        } else {
            applyEnhanced(enhanced);
        }
    }

    function openSettings() {
        syncEditors(true);
        Layout.OpenSettings("prompt-enhancer");
    }

    ctx.AddCommand({
        id: "enhance",
        title: "Prompt Enhancer: Enhance draft",
        description: "Rewrite the current composer draft with the active enhancer profile",
        keywords: "prompt enhance rewrite polish improve draft",
        group: "Prompt Enhancer",
        section: "prompt",
        bind: "mod+shift+e",
        enabled: () => Composer.Active() && !busy,
        run: () => {
            task.spawn(enhanceDraft);
        },
    });

    ctx.AddCommand({
        id: "settings",
        title: "Prompt Enhancer: Settings",
        description: "Open profiles, model, agent and instructions for Prompt Enhancer",
        keywords: "prompt enhance settings profiles instructions",
        group: "Prompt Enhancer",
        run: () => openSettings(),
    });

    ctx.AddSetting({
        id: "enabled",
        title: "Enable prompt enhancer",
        description: "Show the Enhance pill above the composer and allow the Enhance command",
        keywords: "prompt enhance rewrite",
        render: (view) =>
            ui.switch({
                key: "prompt-enhancer-setting-enabled",
                checked: settings().enabled,
                onChange: view.Handler((event) => {
                    updateSettings({ enabled: event.checked === true });
                }),
            }),
    });

    ctx.AddComposerPill({
        id: "enhance",
        order: 20,
        show: () => {
            const current = settings();
            const view = current.enabled
                ? {
                      label: busy ? "Enhancing…" : "Enhance",
                      icon: "prompt",
                      title: "Prompt Enhancer: rewrite the draft before sending",
                  }
                : {
                      label: "Enhance off",
                      icon: "prompt",
                      tone: "warning",
                      title: "Prompt Enhancer is off — open to enable it again",
                  };
            if (busy) view.tone = "accent";
            return view;
        },
        renderMenu: (view) => {
            return view.Memo(
                "prompt-enhancer-menu",
                `${changed.Version()}:${settingsStore.Version()}:${Theme.Current().id}:${I18n.Locale().id}:${Composer.Active()}:${busy}`,
                () => {
                    const current = settings();
                    const profile = activeProfileOf(current);
                    const profileOptions = current.profiles.map((item) => ({
                        value: item.id,
                        label: item.name || "Untitled profile",
                    }));

                    return ui.col({ key: "pe-menu", w: "full", gap: 10, pad: 10 }, [
                        ui.row({ w: "full", align: "center", gap: 8 }, [
                            ui.text("Prompt Enhancer", {
                                size: 13,
                                weight: "semibold",
                                color: "text-strong",
                                grow: 1,
                            }),
                            ui.text(profile.name || "Untitled profile", {
                                size: 11,
                                color: "text-weak",
                                truncate: true,
                                maxW: 120,
                            }),
                        ]),
                        ui.row({ w: "full", gap: 12, align: "center" }, [
                            ui.checkbox({
                                key: "pe-menu-enabled",
                                text: "Enhance",
                                checked: current.enabled,
                                onChange: view.Handler((event) => {
                                    updateSettings({ enabled: event.checked === true });
                                }),
                            }),
                            ui.checkbox({
                                key: "pe-menu-preview",
                                text: "Preview",
                                checked: current.preview,
                                onChange: view.Handler((event) => {
                                    updateSettings({ preview: event.checked === true });
                                }),
                            }),
                        ]),
                        ui.col({ w: "full", gap: 4 }, [
                            ui.text("Profile", { size: 11, color: "text-muted" }),
                            ui.select({
                                key: "pe-menu-profile",
                                value: profile.id,
                                options: profileOptions,
                                onChange: view.Handler((event) => {
                                    if (!event.value) return;
                                    updateSettings({ activeProfileID: event.value });
                                    syncEditors(true);
                                    changed.Fire();
                                }),
                            }),
                        ]),
                        ui.row({ w: "full", gap: 6, align: "center" }, [
                            ui.button({
                                key: "pe-menu-enhance",
                                text: busy ? "Enhancing…" : "Enhance prompt",
                                icon: "prompt",
                                variant: "primary",
                                size: "small",
                                grow: 1,
                                loading: busy,
                                disabled: !Composer.Active() || busy,
                                onPress: view.Handler(() => {
                                    Popover.Close();
                                    task.spawn(enhanceDraft);
                                }),
                            }),
                            ui.iconButton({
                                key: "pe-menu-settings",
                                icon: "settings-gear",
                                label: "Prompt Enhancer settings",
                                size: "small",
                                onPress: view.Handler(() => {
                                    Popover.Close();
                                    openSettings();
                                }),
                            }),
                        ]),
                        ui.text("Shortcut: Mod+Shift+E", {
                            size: 10.5,
                            color: "text-faint",
                            noWrap: true,
                        }),
                    ]);
                }
            );
        },
    });

    ctx.AddPopover({
        id: "model-picker",
        title: "Choose enhancement model",
        width: 360,
        render: (view) => {
            return view.Memo(
                "prompt-enhancer-models",
                `${changed.Version()}:${settingsStore.Version()}:${modelSearch.Version()}:${I18n.Locale().id}:${Theme.Current().id}`,
                () => {
                    const current = settings();
                    const profile = activeProfileOf(current);
                    const all = modelOptions();
                    const query = modelSearch.Text().trim().toLowerCase();
                    const selectedID =
                        profile.providerID && profile.modelID
                            ? `${profile.providerID}:${profile.modelID}`
                            : "__current__";
                    const filtered = query
                        ? all.filter((entry) =>
                              `${entry.label} ${entry.id}`.toLowerCase().includes(query)
                          )
                        : all;

                    const rows = filtered.map((entry) =>
                        ui.row(
                            {
                                key: `model-${entry.id}`,
                                role: "button",
                                selected: entry.id === selectedID,
                                w: "full",
                                h: 30,
                                px: 8,
                                gap: 8,
                                align: "center",
                                radius: 5,
                                hover: "surface-hover",
                                press: "surface-press",
                                onPress: view.Handler(() => {
                                    updateProfile(activeProfileOf(settings()).id, {
                                        providerID: entry.providerID,
                                        modelID: entry.modelID,
                                    });
                                    Popover.Close();
                                    changed.Fire();
                                }),
                            },
                            [
                                ui.text(entry.label, {
                                    size: 12,
                                    color: "text-base",
                                    grow: 1,
                                    truncate: true,
                                }),
                                entry.id === selectedID
                                    ? ui.icon("check", { size: 14, color: "status-success" })
                                    : null,
                            ].filter(Boolean)
                        )
                    );

                    if (!rows.length) {
                        rows.push(
                            ui.text("No models found", {
                                key: "no-models",
                                size: 12,
                                color: "text-weak",
                                pad: 8,
                            })
                        );
                    }

                    return ui.col({ key: "pe-model-picker", w: "full", gap: 8, pad: 8, fill: "surface-1" }, [
                        ui.field({
                            key: "pe-model-search",
                            editor: modelSearch,
                            placeholder: "Search models…",
                            icon: "magnifying-glass",
                            clearable: modelSearch.Text().length > 0,
                        }),
                        ui.col(
                            {
                                key: "pe-model-rows",
                                w: "full",
                                maxH: 280,
                                gap: 2,
                                scrollY: true,
                            },
                            rows
                        ),
                    ]);
                }
            );
        },
    });

    ctx.AddDialog({
        id: "preview",
        title: "Preview enhanced prompt",
        size: "large",
        render: (view) => {
            const current = preview;
            if (!current) return null;

            return view.Memo(
                "prompt-enhancer-preview",
                `${current.revision}:${current.pane}:${current.enhanced.length}:${changed.Version()}:${Theme.Current().id}:${I18n.Locale().id}`,
                () => {
                    const shown = current.pane === "enhanced" ? current.enhanced : current.original;
                    return ui.col({ key: "pe-preview", w: "full", h: "full", gap: 12 }, [
                        ui.dialogHeader({
                            title: "Preview enhanced prompt",
                            description: "This is what will replace your draft. Attachments and references in the composer are kept.",
                            wrapTitle: false,
                        }),
                        ui.row({ w: "full", gap: 6, align: "center" }, [
                            ui.button({
                                key: "pe-preview-tab-enhanced",
                                text: "Enhanced",
                                size: "small",
                                variant: current.pane === "enhanced" ? "outline" : "ghost",
                                onPress: view.Handler(() => {
                                    if (!preview) return;
                                    preview.pane = "enhanced";
                                    changed.Fire();
                                }),
                            }),
                            ui.button({
                                key: "pe-preview-tab-original",
                                text: "Original",
                                size: "small",
                                variant: current.pane === "original" ? "outline" : "ghost",
                                onPress: view.Handler(() => {
                                    if (!preview) return;
                                    preview.pane = "original";
                                    changed.Fire();
                                }),
                            }),
                        ]),
                        ui.col(
                            {
                                key: "pe-preview-body",
                                w: "full",
                                grow: 1,
                                minH: 140,
                                pad: 12,
                                radius: 6,
                                fill: "surface-1",
                                border: "border-weak",
                                scrollY: true,
                            },
                            [
                                ui.text(shown, {
                                    size: 13,
                                    lineHeight: 20,
                                    color: "text-base",
                                    wrap: true,
                                    selectable: true,
                                }),
                            ]
                        ),
                        ui.row({ w: "full", gap: 8, justify: "end" }, [
                            ui.button({
                                key: "pe-preview-cancel",
                                text: "Cancel",
                                variant: "ghost",
                                onPress: view.Handler(() => {
                                    preview = null;
                                    Dialog.Close();
                                    changed.Fire();
                                }),
                            }),
                            ui.button({
                                key: "pe-preview-original",
                                text: "Keep original",
                                variant: "ghost",
                                onPress: view.Handler(() => {
                                    preview = null;
                                    Dialog.Close();
                                    changed.Fire();
                                    Composer.Focus();
                                }),
                            }),
                            ui.button({
                                key: "pe-preview-enhanced",
                                text: "Use enhanced",
                                variant: "primary",
                                onPress: view.Handler(() => {
                                    const choice = preview;
                                    preview = null;
                                    Dialog.Close();
                                    changed.Fire();
                                    if (choice) applyEnhanced(choice.enhanced);
                                }),
                            }),
                        ]),
                    ]);
                }
            );
        },
        onDismiss: () => {
            if (preview) {
                preview = null;
                changed.Fire();
            }
        },
    });

    ctx.AddSettingsPage({
        id: "prompt-enhancer",
        title: "Prompt Enhancer",
        description: "Profiles, model, agent and instructions for rewriting prompts before sending",
        icon: "prompt",
        entries: [
            {
                id: "prompt-enhancer-enabled",
                title: "Enable prompt enhancer",
                description: "Show the Enhance pill above the composer and allow the Enhance command",
                keywords: "prompt enhance rewrite polish model profile",
            },
            {
                id: "prompt-enhancer-preview",
                title: "Preview before replacing",
                description: "Review the rewrite before changing the composer draft",
                keywords: "prompt enhance preview review",
            },
            {
                id: "prompt-enhancer-profile",
                title: "Enhancer profiles",
                description: "Profiles for prompt enhancement: model, agent and instructions",
                keywords: "prompt enhance profile agent instructions model",
            },
        ],
        render: (view) => {
            return view.Memo(
                "prompt-enhancer-settings",
                `${changed.Version()}:${settingsStore.Version()}:${nameEditor.Version()}:${instructionsEditor.Version()}:${modelSearch.Version()}:${agents.length}:${Theme.Current().id}:${I18n.Locale().id}`,
                () => {
                    const current = settings();
                    const profile = activeProfileOf(current);
                    const profileOptions = current.profiles.map((item) => ({
                        value: item.id,
                        label: item.name || "Untitled profile",
                    }));
                    const agentOptions = [
                        { value: "", label: "No agent" },
                        ...agents.map((agent) => ({ value: agent.id, label: agent.name })),
                    ];
                    if (profile.agent && !agentOptions.some((option) => option.value === profile.agent)) {
                        agentOptions.push({ value: profile.agent, label: `${profile.agent} (unavailable)` });
                    }
                    const entries = modelOptions();
                    const selectedLabel = modelLabel(profile, entries);

                    return ui.col(
                        {
                            key: "pe-settings-page",
                            w: "full",
                            h: "full",
                            fill: "bg-base",
                            pad: 16,
                            gap: 16,
                            scrollY: true,
                        },
                        [
                            ui.col({ key: "pe-intro", w: "full", gap: 4 }, [
                                ui.text("Prompt Enhancer", {
                                    size: 16,
                                    weight: "semibold",
                                    color: "text-strong",
                                }),
                                ui.text(
                                    "Rewrite a draft with a model before sending. Run Enhance from the pill above the composer or press Mod+Shift+E.",
                                    { size: 12, color: "text-weak", wrap: true }
                                ),
                            ]),
                            ui.settingsList({ key: "pe-behaviour", title: "Behaviour" }, [
                                ui.settingsRow(
                                    {
                                        id: "prompt-enhancer-enabled",
                                        title: "Enable prompt enhancer",
                                        description: "Show the Enhance pill above the composer and allow the Enhance command",
                                    },
                                    ui.switch({
                                        key: "pe-enabled-switch",
                                        checked: current.enabled,
                                        onChange: view.Handler((event) => {
                                            updateSettings({ enabled: event.checked === true });
                                        }),
                                    })
                                ),
                                ui.settingsRow(
                                    {
                                        id: "prompt-enhancer-preview",
                                        title: "Preview before replacing",
                                        description: "Review the rewrite before changing the composer draft",
                                    },
                                    ui.switch({
                                        key: "pe-preview-switch",
                                        checked: current.preview,
                                        onChange: view.Handler((event) => {
                                            updateSettings({ preview: event.checked === true });
                                        }),
                                    })
                                ),
                            ]),
                            ui.col({ key: "pe-profile-section", w: "full", gap: 8 }, [
                                ui.settingsList({ key: "pe-profile-list", title: "Profile" }, [
                                    ui.settingsRow(
                                        {
                                            id: "prompt-enhancer-profile",
                                            title: "Enhancer profiles",
                                            description: "Each profile has its own model, agent and instructions.",
                                        },
                                        ui.row({ gap: 6, align: "center" }, [
                                            ui.select({
                                                key: "pe-profile-select",
                                                value: profile.id,
                                                options: profileOptions,
                                                onChange: view.Handler((event) => {
                                                    if (!event.value) return;
                                                    updateSettings({ activeProfileID: event.value });
                                                    syncEditors(true);
                                                    changed.Fire();
                                                }),
                                            }),
                                            ui.button({
                                                key: "pe-profile-new",
                                                text: "New",
                                                size: "small",
                                                variant: "ghost",
                                                onPress: view.Handler(() => addProfile()),
                                            }),
                                            ui.button({
                                                key: "pe-profile-duplicate",
                                                text: "Duplicate",
                                                size: "small",
                                                variant: "ghost",
                                                onPress: view.Handler(() => duplicateProfile()),
                                            }),
                                            ui.button({
                                                key: "pe-profile-delete",
                                                text: "Delete",
                                                size: "small",
                                                variant: "ghost",
                                                disabled: current.profiles.length <= 1,
                                                onPress: view.Handler(() => deleteProfile()),
                                            }),
                                        ])
                                    ),
                                ]),
                                ui.col(
                                    {
                                        key: "pe-profile-card",
                                        w: "full",
                                        pad: 12,
                                        gap: 12,
                                        radius: 8,
                                        fill: "surface-1",
                                        border: "border-weak",
                                    },
                                    [
                                        ui.col({ key: "pe-name-field", w: "full", gap: 5 }, [
                                            ui.text("Profile name", {
                                                size: 12,
                                                weight: "medium",
                                                color: "text-base",
                                            }),
                                            ui.field({
                                                key: "pe-profile-name",
                                                editor: nameEditor,
                                                placeholder: "Profile name",
                                                clearable: nameEditor.Text().length > 0,
                                            }),
                                        ]),
                                        ui.col({ key: "pe-agent-field", w: "full", gap: 5 }, [
                                            ui.text("Agent", {
                                                size: 12,
                                                weight: "medium",
                                                color: "text-base",
                                            }),
                                            ui.select({
                                                key: "pe-profile-agent",
                                                value: profile.agent || "",
                                                options: agentOptions,
                                                onChange: view.Handler((event) => {
                                                    updateProfile(profile.id, {
                                                        agent: event.value || undefined,
                                                    });
                                                }),
                                            }),
                                            ui.text(
                                                "The agent's instructions and description are added as context for the rewrite.",
                                                { size: 11, color: "text-weak", wrap: true }
                                            ),
                                        ]),
                                        ui.col({ key: "pe-model-field", w: "full", gap: 5 }, [
                                            ui.text("Model", {
                                                size: 12,
                                                weight: "medium",
                                                color: "text-base",
                                            }),
                                            ui.row(
                                                {
                                                    key: "pe-profile-model",
                                                    role: "button",
                                                    label: "Choose enhancement model",
                                                    w: "full",
                                                    h: 30,
                                                    px: 10,
                                                    gap: 8,
                                                    align: "center",
                                                    radius: 6,
                                                    fill: "surface-2",
                                                    border: "border-base",
                                                    hover: "surface-hover",
                                                    press: "surface-press",
                                                    onPress: view.Handler(() => {
                                                        Popover.Toggle({
                                                            id: "model-picker",
                                                            anchorKey: "pe-profile-model",
                                                            side: "bottom",
                                                            align: "start",
                                                            gap: 4,
                                                        });
                                                    }),
                                                },
                                                [
                                                    ui.text(selectedLabel, {
                                                        size: 12,
                                                        color: "text-base",
                                                        grow: 1,
                                                        truncate: true,
                                                    }),
                                                    ui.icon("chevron-down", {
                                                        size: 14,
                                                        color: "icon-weak",
                                                    }),
                                                ]
                                            ),
                                        ]),
                                        ui.col({ key: "pe-instructions-field", w: "full", gap: 5 }, [
                                            ui.text("Enhancement instructions", {
                                                size: 12,
                                                weight: "medium",
                                                color: "text-base",
                                            }),
                                            ui.field({
                                                key: "pe-profile-instructions",
                                                editor: instructionsEditor,
                                                placeholder: "How the model should rewrite a prompt",
                                                multiline: true,
                                                h: 180,
                                            }),
                                        ]),
                                    ]
                                ),
                            ]),
                            ui.row({ key: "pe-footer", w: "full", gap: 8 }, [
                                ui.button({
                                    key: "pe-reset",
                                    text: "Restore defaults",
                                    variant: "ghost",
                                    onPress: view.Handler(() => resetSettings()),
                                }),
                            ]),
                        ]
                    );
                }
            );
        },
    });

    ctx.FocusChanged.Connect((focused) => {
        if (focused && System.Now() - agentsLoadedAt > 30_000) task.spawn(loadAgents);
    });

    syncEditors(true);
    task.spawn(loadAgents);
});
