import {
  ChannelType,
  Client,
  Collection,
  GatewayIntentBits,
  MessageFlags,
  PermissionsBitField
} from "discord.js";
import { VedoPrivateRoomManager } from "../src/vedo/VedoPrivateRoomManager";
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

describe("VedoPrivateRoomManager & /oda Panel Unit Tests", () => {
  const createdClients: Client[] = [];
  const createdManagers: VedoPrivateRoomManager[] = [];

  beforeEach(() => {
    jest.spyOn(VedoDatabase, "savePrivateRoomSettings").mockResolvedValue(true);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    while (createdManagers.length > 0) {
      createdManagers.pop()?.clearAllTimers();
    }
    while (createdClients.length > 0) {
      await createdClients.pop()?.destroy();
    }
  });

  it("should register /oda slash command and reject unauthorized invocation", async () => {
    const bot = new VedoGuardBot(createTestConfig());
    createdClients.push(bot.client);

    const defs = bot.getSlashCommandDefinitions();
    const odaDef = defs.find((d) => d.name === "oda");
    expect(odaDef).toBeDefined();
    expect(odaDef.options.map((o: any) => o.name)).toEqual(["ayarla", "kur"]);

    const replyMock = jest.fn().mockResolvedValue(undefined);
    await bot.handleOdaCommand({
      user: { id: "user_99" },
      guild: { id: "guild_1", ownerId: "owner_2" },
      memberPermissions: new PermissionsBitField([]),
      options: { getSubcommand: () => "kur" },
      reply: replyMock
    } as any);

    expect(replyMock).toHaveBeenCalledTimes(1);
    const payload = replyMock.mock.calls[0][0];
    expect(payload.flags).toContain(MessageFlags.IsComponentsV2);
    expect(payload.flags).toContain(MessageFlags.Ephemeral);
  });

  it("should build black-and-white Components V2 room panel with all 5 control buttons", async () => {
    const client = new Client({ intents: [GatewayIntentBits.Guilds] });
    createdClients.push(client);
    const manager = new VedoPrivateRoomManager(client);
    createdManagers.push(manager);

    manager.loadSettings("guild_1", {
      creatorChannelId: "vc_creator",
      categoryId: "cat_rooms",
      defaultUserLimit: 5,
      activeRooms: {}
    });

    const panel = await manager.getPanelContainer({
      id: "guild_1",
      iconURL: () => null
    } as any);
    const reply = panel.toReply();
    const json = reply.components[0].toJSON() as any;
    const actionRow = json.components.find((c: any) => c.type === 1);

    expect(reply.flags).toContain(MessageFlags.IsComponentsV2);
    expect((reply as any).embeds).toBeUndefined();
    expect(json.accent_color).toBe(0xffffff);
    expect(actionRow.components.map((b: any) => b.custom_id)).toEqual([
      "vedo_room_create_btn",
      "vedo_room_rename_btn",
      "vedo_room_limit_btn",
      "vedo_room_lock_btn",
      "vedo_room_delete_btn"
    ]);
  });

  it("should create a personal voice room on join-to-create and delete when empty", async () => {
    const client = new Client({ intents: [GatewayIntentBits.Guilds] });
    createdClients.push(client);
    Object.defineProperty(client, "user", { value: { id: "bot_1" }, configurable: true });

    const manager = new VedoPrivateRoomManager(client);
    createdManagers.push(manager);
    manager.loadSettings("guild_1", {
      creatorChannelId: "vc_creator",
      categoryId: "cat_rooms",
      defaultUserLimit: 4,
      activeRooms: {}
    });

    const deleteMock = jest.fn().mockResolvedValue(undefined);
    const createdVoiceChannel: any = {
      id: "vc_user_1",
      type: ChannelType.GuildVoice,
      isVoiceBased: () => true,
      members: new Collection<string, any>([["user_1", {}]]),
      delete: deleteMock,
      permissionOverwrites: { cache: new Collection(), edit: jest.fn() }
    };

    const channelsCache = new Collection<string, any>([
      ["cat_rooms", { id: "cat_rooms", type: ChannelType.GuildCategory }],
      ["vc_creator", { id: "vc_creator", type: ChannelType.GuildVoice, isVoiceBased: () => true }]
    ]);

    const channelsCreate = jest.fn().mockImplementation(async () => {
      channelsCache.set(createdVoiceChannel.id, createdVoiceChannel);
      return createdVoiceChannel;
    });

    const mockGuild: any = {
      id: "guild_1",
      members: {
        me: {
          id: "bot_1",
          permissions: new PermissionsBitField([PermissionsBitField.Flags.ManageChannels])
        }
      },
      channels: {
        cache: channelsCache,
        fetch: jest.fn(async (id: string) => channelsCache.get(id) || null),
        create: channelsCreate
      }
    };

    const setChannelMock = jest.fn().mockResolvedValue(undefined);
    const memberMock: any = {
      id: "user_1",
      displayName: "Vedo",
      user: { bot: false, username: "vedo" },
      voice: { setChannel: setChannelMock }
    };

    await manager.handleVoiceStateUpdate(
      { guild: mockGuild, channelId: null } as any,
      {
        guild: mockGuild,
        channelId: "vc_creator",
        channel: { parentId: "cat_rooms" },
        member: memberMock
      } as any
    );

    expect(channelsCreate).toHaveBeenCalledTimes(1);
    expect(channelsCreate.mock.calls[0][0].userLimit).toBe(4);
    expect(setChannelMock).toHaveBeenCalledWith(createdVoiceChannel);
    expect(manager.isPrivateRoom("guild_1", "vc_user_1")).toBe(true);

    createdVoiceChannel.members.clear();
    await manager.handleVoiceStateUpdate(
      { guild: mockGuild, channelId: "vc_user_1", channel: createdVoiceChannel } as any,
      { guild: mockGuild, channelId: null } as any
    );

    expect(deleteMock).toHaveBeenCalledTimes(1);
    expect(manager.isPrivateRoom("guild_1", "vc_user_1")).toBe(false);
  });

  it("should toggle room lock, rename, and reject users without an active room", async () => {
    const client = new Client({ intents: [GatewayIntentBits.Guilds] });
    createdClients.push(client);
    const manager = new VedoPrivateRoomManager(client);
    createdManagers.push(manager);

    const overwritesCache = new Collection<string, any>();
    const owEditMock = jest.fn().mockResolvedValue(undefined);
    const setNameMock = jest.fn().mockResolvedValue(undefined);
    const roomChannel: any = {
      id: "vc_owned",
      isVoiceBased: () => true,
      permissionOverwrites: { cache: overwritesCache, edit: owEditMock },
      setName: setNameMock
    };

    const mockGuild: any = {
      id: "guild_1",
      channels: {
        cache: new Collection([["vc_owned", roomChannel]]),
        fetch: jest.fn().mockResolvedValue(roomChannel)
      }
    };

    manager.loadSettings("guild_1", {
      creatorChannelId: null,
      categoryId: null,
      defaultUserLimit: 0,
      activeRooms: {
        vc_owned: {
          channelId: "vc_owned",
          ownerId: "user_1",
          guildId: "guild_1",
          createdAt: Date.now()
        }
      }
    });

    const strangerReply = jest.fn().mockResolvedValue(undefined);
    await manager.handleButtonInteraction({
      customId: "vedo_room_lock_btn",
      guild: mockGuild,
      user: { id: "user_other" },
      reply: strangerReply
    } as any);
    expect(JSON.stringify(strangerReply.mock.calls[0][0].components[0].toJSON())).toContain(
      "Aktif Odanız Yok"
    );

    const ownerEditReply = jest.fn().mockResolvedValue(undefined);
    await manager.handleButtonInteraction({
      customId: "vedo_room_lock_btn",
      guild: mockGuild,
      user: { id: "user_1" },
      deferReply: jest.fn().mockResolvedValue(undefined),
      editReply: ownerEditReply
    } as any);

    expect(owEditMock).toHaveBeenCalledWith(
      "guild_1",
      { Connect: false },
      expect.any(Object)
    );
    expect(JSON.stringify(ownerEditReply.mock.calls[0][0].components[0].toJSON())).toContain(
      "kilitlendi"
    );

    const renameReply = jest.fn().mockResolvedValue(undefined);
    await manager.handleModalSubmit({
      customId: "vedo_room_modal_rename",
      guild: mockGuild,
      user: { id: "user_1" },
      fields: { getTextInputValue: () => "Toplantı" },
      reply: renameReply
    } as any);
    expect(setNameMock).toHaveBeenCalledWith("Toplantı", expect.any(String));
  });
});
