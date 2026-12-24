import {
  Client,
  Collection,
  GatewayIntentBits,
  IntentsBitField,
  MessageFlags,
  Partials,
  PermissionsBitField
} from "discord.js";
import { VedoAutoRoleManager } from "../src/vedo/VedoAutoRoleManager";
import { VedoGuardBot, IVedoGuardConfig } from "../src/vedo/VedoGuardBot";
import { VedoDatabase } from "../src/vedo/VedoDatabase";

const createTestConfig = (): IVedoGuardConfig => ({
  guildId: "guild_1",
  botOwnerId: "owner_1",
  botOfflineMode: false,
  logChannelId: "log_1",
  whitelistedUsers: [],
  whitelistedRoles: [],
  limits: {
    ban: { limit: 3, windowMs: 10000 },
    timeout: { limit: 3, windowMs: 10000 },
    channelDelete: { limit: 2, windowMs: 10000 },
    roleDelete: { limit: 2, windowMs: 10000 },
    spam: {
      messageThreshold: 5,
      windowMs: 3000,
      maxWarnings: 2,
      timeoutDurationMs: 300000
    }
  }
});

describe("VedoAutoRoleManager & /otorol Panel Unit Tests", () => {
  const createdClients: Client[] = [];

  beforeEach(() => {
    jest.spyOn(VedoDatabase, "saveAutoRoleSettings").mockResolvedValue(true);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    while (createdClients.length > 0) {
      await createdClients.pop()?.destroy();
    }
  });

  it("should register /otorol slash command with panel and reaction subcommands and enable reaction intent", () => {
    const bot = new VedoGuardBot(createTestConfig());
    createdClients.push(bot.client);

    const defs = bot.getSlashCommandDefinitions();
    const otorolDef = defs.find((d) => d.name === "otorol");
    expect(otorolDef).toBeDefined();
    expect(otorolDef.options.map((o: any) => o.name)).toEqual([
      "ekle",
      "cikar",
      "alinacak-rol",
      "liste",
      "kur",
      "tepki-ekle",
      "tepki-cikar",
      "tepki-liste"
    ]);
    expect(bot.client.options.partials).toContain(Partials.Reaction);
    expect(
      new IntentsBitField(bot.client.options.intents).has(
        GatewayIntentBits.GuildMessageReactions
      )
    ).toBe(true);
  });

  it("should reject dangerous admin, managed, everyone, and uneditable roles", async () => {
    const manager = new VedoAutoRoleManager();
    const guild: any = { id: "guild_1" };

    const everyoneRes = await manager.addRole(guild, {
      id: "guild_1",
      name: "@everyone",
      managed: false,
      editable: true
    } as any);
    expect(everyoneRes.ok).toBe(false);

    const adminRoleRes = await manager.addRole(guild, {
      id: "role_admin",
      name: "Admin",
      managed: false,
      editable: true,
      permissions: new PermissionsBitField([PermissionsBitField.Flags.Administrator])
    } as any);
    expect(adminRoleRes.ok).toBe(false);

    const managedRes = await manager.addRole(guild, {
      id: "role_bot",
      name: "Bot",
      managed: true,
      editable: true
    } as any);
    expect(managedRes.ok).toBe(false);

    const safeRoleRes = await manager.addRole(guild, {
      id: "role_duyuru",
      name: "Duyuru",
      managed: false,
      editable: true,
      permissions: new PermissionsBitField([PermissionsBitField.Flags.SendMessages])
    } as any);
    expect(safeRoleRes.ok).toBe(true);
  });

  it("should build button panel for 1-5 roles and select menu panel for 6+ roles in monochrome UI V2", async () => {
    const manager = new VedoAutoRoleManager();
    const rolesCache = new Collection<string, any>();

    for (let i = 1; i <= 6; i++) {
      rolesCache.set(`r_${i}`, {
        id: `r_${i}`,
        name: `Rol ${i}`,
        managed: false,
        editable: true,
        permissions: new PermissionsBitField([])
      });
    }

    const mockGuild: any = {
      id: "guild_1",
      iconURL: () => null,
      roles: { cache: rolesCache }
    };

    await manager.addRole(mockGuild, rolesCache.get("r_1"));
    await manager.addRole(mockGuild, rolesCache.get("r_2"));

    const btnPanel = await manager.getPanelContainer(mockGuild);
    const btnReply = btnPanel.toReply();
    const btnContainer = btnReply.components[0].toJSON() as any;
    expect(btnReply.flags).toContain(MessageFlags.IsComponentsV2);
    expect((btnReply as any).embeds).toBeUndefined();
    expect(btnContainer.accent_color).toBe(0xffffff);
    const btnRow = btnContainer.components.find((c: any) => c.type === 1);
    expect(btnRow.components.map((b: any) => b.custom_id)).toEqual([
      "vedo_autorol_toggle_r_1",
      "vedo_autorol_toggle_r_2"
    ]);

    for (let i = 3; i <= 6; i++) {
      await manager.addRole(mockGuild, rolesCache.get(`r_${i}`));
    }

    const menuPanel = await manager.getPanelContainer(mockGuild);
    const menuReply = menuPanel.toReply();
    const menuContainer = menuReply.components[0].toJSON() as any;
    const selectRow = menuContainer.components.find(
      (c: any) => c.type === 1 && c.components?.[0]?.type === 3
    );
    expect(selectRow).toBeDefined();
    expect(selectRow.components[0].custom_id).toBe("vedo_autorol_select");
    expect(selectRow.components[0].options).toHaveLength(6);
  });

  it("should toggle role on/off for member and block unconfigured role IDs", async () => {
    const manager = new VedoAutoRoleManager();
    const safeRole: any = {
      id: "role_etkinlik",
      name: "Etkinlik",
      managed: false,
      editable: true,
      permissions: new PermissionsBitField([])
    };

    const memberRolesCache = new Collection<string, any>();
    const addRoleMock = jest.fn().mockImplementation(async (r: any) => {
      memberRolesCache.set(r.id, r);
    });
    const removeRoleMock = jest.fn().mockImplementation(async (r: any) => {
      memberRolesCache.delete(r.id);
    });

    const mockMember: any = {
      id: "member_1",
      roles: {
        cache: memberRolesCache,
        add: addRoleMock,
        remove: removeRoleMock
      }
    };

    const mockGuild: any = {
      id: "guild_1",
      roles: { cache: new Collection([["role_etkinlik", safeRole]]) },
      members: { fetch: jest.fn().mockResolvedValue(mockMember) }
    };

    await manager.addRole(mockGuild, safeRole);

    const dateNowSpy = jest.spyOn(Date, "now").mockReturnValue(5000);
    try {
      const blockedReply = jest.fn().mockResolvedValue(undefined);
      await manager.handleButtonInteraction({
        customId: "vedo_autorol_toggle_unlisted_999",
        guild: mockGuild,
        user: { id: "member_1" },
        reply: blockedReply
      } as any);
      expect(JSON.stringify(blockedReply.mock.calls[0][0].components[0].toJSON())).toContain(
        "Artık Aktif Değil"
      );

      dateNowSpy.mockReturnValue(10000);
      const addEditReply = jest.fn().mockResolvedValue(undefined);
      await manager.handleButtonInteraction({
        customId: "vedo_autorol_toggle_role_etkinlik",
        guild: mockGuild,
        user: { id: "member_1" },
        reply: jest.fn().mockResolvedValue(undefined),
        deferReply: jest.fn().mockResolvedValue(undefined),
        editReply: addEditReply
      } as any);

      expect(addRoleMock).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(addEditReply.mock.calls[0][0].components[0].toJSON())).toContain(
        "Rol Verildi"
      );

      dateNowSpy.mockReturnValue(10500);
      const cooldownReply = jest.fn().mockResolvedValue(undefined);
      await manager.handleButtonInteraction({
        customId: "vedo_autorol_toggle_role_etkinlik",
        guild: mockGuild,
        user: { id: "member_1" },
        reply: cooldownReply,
        deferReply: jest.fn().mockResolvedValue(undefined),
        editReply: jest.fn().mockResolvedValue(undefined)
      } as any);
      expect(cooldownReply).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(cooldownReply.mock.calls[0][0].components[0].toJSON())).toContain(
        "Çok Hızlı İşlem"
      );
      expect(addRoleMock).toHaveBeenCalledTimes(1);

      dateNowSpy.mockReturnValue(15000);
      const removeEditReply = jest.fn().mockResolvedValue(undefined);
      await manager.handleSelectMenuInteraction({
        customId: "vedo_autorol_select",
        values: ["role_etkinlik"],
        guild: mockGuild,
        user: { id: "member_1" },
        reply: jest.fn().mockResolvedValue(undefined),
        deferReply: jest.fn().mockResolvedValue(undefined),
        editReply: removeEditReply
      } as any);

      expect(removeRoleMock).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(removeEditReply.mock.calls[0][0].components[0].toJSON())).toContain(
        "Rol Alındı"
      );
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it("should parse message links, bind reaction role, grant on add, remove on unreact, and list UI V2", async () => {
    const manager = new VedoAutoRoleManager();
    const safeRole: any = {
      id: "role_oyun",
      name: "Oyun",
      managed: false,
      editable: true,
      permissions: new PermissionsBitField([])
    };

    const badLink = manager.parseMessageReference(
      "111111111111111111",
      "https://discord.com/channels/999999999999999999/222222222222222222/333333333333333333",
      "444444444444444444"
    );
    expect(badLink.ok).toBe(false);

    const goodLink = manager.parseMessageReference(
      "111111111111111111",
      "https://discord.com/channels/111111111111111111/222222222222222222/333333333333333333",
      "444444444444444444"
    );
    expect(goodLink).toEqual({
      ok: true,
      channelId: "222222222222222222",
      messageId: "333333333333333333"
    });

    const rawIdRef = manager.parseMessageReference(
      "111111111111111111",
      "333333333333333333",
      "444444444444444444"
    );
    expect(rawIdRef).toEqual({
      ok: true,
      channelId: "444444444444444444",
      messageId: "333333333333333333"
    });

    const reactMock = jest.fn().mockResolvedValue(undefined);
    const targetMessage: any = {
      id: "333333333333333333",
      react: reactMock,
      reactions: { cache: new Collection() }
    };

    const memberRolesCache = new Collection<string, any>();
    const addRoleMock = jest.fn().mockImplementation(async (r: any) => {
      memberRolesCache.set(r.id, r);
    });
    const removeRoleMock = jest.fn().mockImplementation(async (r: any) => {
      memberRolesCache.delete(r.id);
    });

    const mockMember: any = {
      id: "user_1",
      roles: {
        cache: memberRolesCache,
        add: addRoleMock,
        remove: removeRoleMock
      }
    };

    const mockGuild: any = {
      id: "111111111111111111",
      iconURL: () => null,
      roles: { cache: new Collection([["role_oyun", safeRole]]) },
      channels: {
        cache: new Collection([
          [
            "222222222222222222",
            {
              id: "222222222222222222",
              messages: { fetch: jest.fn().mockResolvedValue(targetMessage) }
            }
          ]
        ])
      },
      members: { fetch: jest.fn().mockResolvedValue(mockMember) }
    };

    const adminReject = await manager.addReactionBinding(mockGuild, {
      channelId: "222222222222222222",
      messageId: "333333333333333333",
      emojiInput: "🔥",
      role: {
        id: "role_admin",
        name: "Admin",
        managed: false,
        editable: true,
        permissions: new PermissionsBitField([PermissionsBitField.Flags.Administrator])
      } as any
    });
    expect(adminReject.ok).toBe(false);

    const bindRes = await manager.addReactionBinding(mockGuild, {
      channelId: "222222222222222222",
      messageId: "333333333333333333",
      emojiInput: "🔥",
      role: safeRole
    });
    expect(bindRes.ok).toBe(true);
    expect(reactMock).toHaveBeenCalledWith("🔥");

    await manager.handleMessageReactionAdd(
      {
        partial: false,
        message: { id: "333333333333333333", guild: mockGuild },
        emoji: { id: null, name: "🔥" }
      } as any,
      { id: "bot_1", bot: true } as any
    );
    expect(addRoleMock).not.toHaveBeenCalled();

    await manager.handleMessageReactionAdd(
      {
        partial: false,
        message: { id: "333333333333333333", guild: mockGuild },
        emoji: { id: null, name: "🔥" }
      } as any,
      { id: "user_1", bot: false } as any
    );
    expect(addRoleMock).toHaveBeenCalledTimes(1);

    await manager.handleMessageReactionRemove(
      {
        partial: true,
        fetch: jest.fn().mockResolvedValue({
          partial: false,
          message: { id: "333333333333333333", guild: mockGuild },
          emoji: { id: null, name: "🔥" }
        })
      } as any,
      { id: "user_1", bot: false } as any
    );
    expect(removeRoleMock).toHaveBeenCalledTimes(1);

    const listContainer = await manager.getReactionListContainer(mockGuild);
    const listReply = listContainer.toReply();
    expect(listReply.flags).toContain(MessageFlags.IsComponentsV2);
    expect((listReply as any).embeds).toBeUndefined();
    expect(JSON.stringify(listReply.components[0].toJSON())).toContain("role_oyun");

    const removeRes = await manager.removeReactionBinding(
      "111111111111111111",
      "333333333333333333",
      "🔥"
    );
    expect(removeRes.ok).toBe(true);
  });

  it("should configure alinacak-rol and remove unregistered role on button click and reaction add", async () => {
    const manager = new VedoAutoRoleManager();
    const uyeRole: any = {
      id: "role_uye",
      name: "Querencia",
      managed: false,
      editable: true,
      permissions: new PermissionsBitField([])
    };
    const unregRole: any = {
      id: "role_unregistered",
      name: "Unregistered",
      managed: false,
      editable: true,
      permissions: new PermissionsBitField([])
    };

    const memberRolesCache = new Collection<string, any>([["role_unregistered", unregRole]]);
    const addRoleMock = jest.fn().mockImplementation(async (r: any) => {
      memberRolesCache.set(r.id, r);
    });
    const removeRoleMock = jest.fn().mockImplementation(async (r: any) => {
      memberRolesCache.delete(r.id);
    });

    const mockMember: any = {
      id: "member_new",
      roles: {
        cache: memberRolesCache,
        add: addRoleMock,
        remove: removeRoleMock
      }
    };

    const targetMessage: any = {
      id: "333333333333333333",
      react: jest.fn().mockResolvedValue(undefined),
      reactions: { cache: new Collection() }
    };

    const mockGuild: any = {
      id: "111111111111111111",
      iconURL: () => null,
      roles: {
        cache: new Collection([
          ["role_uye", uyeRole],
          ["role_unregistered", unregRole]
        ])
      },
      channels: {
        cache: new Collection([
          [
            "222222222222222222",
            {
              id: "222222222222222222",
              messages: { fetch: jest.fn().mockResolvedValue(targetMessage) }
            }
          ]
        ])
      },
      members: { fetch: jest.fn().mockResolvedValue(mockMember) }
    };

    const rejectAdmin = await manager.setRemoveRole(mockGuild, {
      id: "role_admin",
      name: "Admin",
      managed: false,
      editable: true,
      permissions: new PermissionsBitField([PermissionsBitField.Flags.Administrator])
    } as any);
    expect(rejectAdmin.ok).toBe(false);

    const setRes = await manager.setRemoveRole(mockGuild, unregRole);
    expect(setRes).toEqual({
      ok: true,
      persisted: true,
      removeRoleId: "role_unregistered"
    });

    await manager.addRole(mockGuild, uyeRole);

    const editReplyMock = jest.fn().mockResolvedValue(undefined);
    await manager.handleButtonInteraction({
      customId: "vedo_autorol_toggle_role_uye",
      guild: mockGuild,
      user: { id: "member_new" },
      reply: jest.fn().mockResolvedValue(undefined),
      deferReply: jest.fn().mockResolvedValue(undefined),
      editReply: editReplyMock
    } as any);

    expect(addRoleMock).toHaveBeenCalledWith(uyeRole, expect.any(String));
    expect(removeRoleMock).toHaveBeenCalledWith(unregRole, expect.any(String));
    expect(memberRolesCache.has("role_uye")).toBe(true);
    expect(memberRolesCache.has("role_unregistered")).toBe(false);

    const replyJson = JSON.stringify(editReplyMock.mock.calls[0][0].components[0].toJSON());
    expect(replyJson).toContain("Rol Verildi");
    expect(replyJson).toContain("role_unregistered");

    memberRolesCache.delete("role_uye");
    memberRolesCache.set("role_unregistered", unregRole);
    await manager.addReactionBinding(mockGuild, {
      channelId: "222222222222222222",
      messageId: "333333333333333333",
      emojiInput: "✅",
      role: uyeRole
    });

    await manager.handleMessageReactionAdd(
      {
        partial: false,
        message: { id: "333333333333333333", guild: mockGuild },
        emoji: { id: null, name: "✅" }
      } as any,
      { id: "member_new", bot: false } as any
    );

    expect(memberRolesCache.has("role_uye")).toBe(true);
    expect(memberRolesCache.has("role_unregistered")).toBe(false);
  });
});
