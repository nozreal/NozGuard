import {
  ActionRowBuilder,
  ButtonInteraction,
  ChannelType,
  Client,
  Guild,
  GuildMember,
  MessageFlags,
  ModalBuilder,
  ModalSubmitInteraction,
  PermissionsBitField,
  TextChannel,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
  UserSelectMenuInteraction,
  VoiceBasedChannel,
  VoiceState
} from "discord.js";
import {
  IVedoPrivateRoomRecord,
  IVedoPrivateRoomSettings,
  VedoDatabase
} from "./VedoDatabase";
import { VedoContainerBuilder, VEDO_THEME_COLORS } from "./VedoContainerBuilder";
import { VedoThemeCard } from "./VedoThemeCard";

const ROOM_COOLDOWN_MS = 5000;
const EMPTY_GRACE_MS = 60000;

export class VedoPrivateRoomManager {
  private client: Client;
  private settingsByGuild: Map<string, IVedoPrivateRoomSettings> = new Map();
  private userCooldowns: Map<string, number> = new Map();
  private pendingGraceTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();

  constructor(client: Client) {
    this.client = client;
  }

  public loadSettings(guildId: string, settings?: IVedoPrivateRoomSettings | null): void {
    if (settings) {
      this.settingsByGuild.set(guildId, {
        creatorChannelId: settings.creatorChannelId || null,
        menuChannelId: settings.menuChannelId || null,
        categoryId: settings.categoryId || null,
        defaultUserLimit: settings.defaultUserLimit || 0,
        activeRooms: settings.activeRooms ? { ...settings.activeRooms } : {}
      });
    } else {
      this.settingsByGuild.delete(guildId);
    }
  }

  public getSettings(guildId: string): IVedoPrivateRoomSettings {
    const existing = this.settingsByGuild.get(guildId);
    if (existing) {
      return existing;
    }
    const empty: IVedoPrivateRoomSettings = {
      creatorChannelId: null,
      menuChannelId: null,
      categoryId: null,
      defaultUserLimit: 0,
      activeRooms: {}
    };
    this.settingsByGuild.set(guildId, empty);
    return empty;
  }

  public clearAllTimers(): void {
    for (const timer of this.pendingGraceTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingGraceTimers.clear();
  }

  private clearGraceTimer(channelId: string): void {
    const timer = this.pendingGraceTimers.get(channelId);
    if (timer) {
      clearTimeout(timer);
      this.pendingGraceTimers.delete(channelId);
    }
  }

  private async persistSettings(guildId: string): Promise<boolean> {
    const current = this.getSettings(guildId);
    return await VedoDatabase.savePrivateRoomSettings(guildId, current);
  }

  public findOwnerRoom(guildId: string, ownerId: string): IVedoPrivateRoomRecord | null {
    const settings = this.getSettings(guildId);
    const rooms = settings.activeRooms || {};
    for (const record of Object.values(rooms)) {
      if (record && record.ownerId === ownerId) {
        return record;
      }
    }
    return null;
  }

  public isPrivateRoom(guildId: string, channelId: string): boolean {
    const settings = this.getSettings(guildId);
    return Boolean(settings.activeRooms && settings.activeRooms[channelId]);
  }

  public async configure(
    guild: Guild,
    options: {
      creatorChannelId?: string | null;
      categoryId?: string | null;
      defaultUserLimit?: number;
      autoCreateCreatorChannel?: boolean;
    }
  ): Promise<{ settings: IVedoPrivateRoomSettings; persisted: boolean }> {
    const current = this.getSettings(guild.id);

    if (options.categoryId !== undefined) {
      current.categoryId = options.categoryId;
    }
    if (options.defaultUserLimit !== undefined) {
      current.defaultUserLimit = Math.max(0, Math.min(99, Math.floor(options.defaultUserLimit)));
    }
    if (options.creatorChannelId !== undefined) {
      current.creatorChannelId = options.creatorChannelId;
    } else if (options.autoCreateCreatorChannel && !current.creatorChannelId) {
      const createdVoice = await guild.channels
        .create({
          name: "➕ | Oda Oluştur",
          type: ChannelType.GuildVoice,
          parent: current.categoryId || undefined
        })
        .catch(() => null);
      if (createdVoice) {
        current.creatorChannelId = createdVoice.id;
      }
    }

    if (!current.activeRooms) {
      current.activeRooms = {};
    }

    this.settingsByGuild.set(guild.id, current);
    const persisted = await this.persistSettings(guild.id);
    return { settings: current, persisted };
  }

  public async setupRoomSystem(
    guild: Guild,
    customTargetChannel?: TextChannel | null
  ): Promise<
    | {
        ok: true;
        menuChannel: TextChannel;
        categoryId: string | null;
        creatorChannelId: string | null;
        persisted: boolean;
      }
    | { ok: false; reason: string }
  > {
    const current = this.getSettings(guild.id);

    let botMember = guild.members?.me || null;
    if (!botMember && guild.members && typeof guild.members.fetchMe === "function") {
      botMember = await guild.members.fetchMe().catch(() => null);
    }
    if (!customTargetChannel && botMember && !botMember.permissions?.has(PermissionsBitField.Flags.ManageChannels)) {
      return {
        ok: false,
        reason: "Otomatik kategori ve kanal kurulumu için botun 'Kanalları Yönet' yetkisi olmalıdır."
      };
    }

    let categoryCh: any = null;
    if (current.categoryId) {
      categoryCh = guild.channels.cache.get(current.categoryId) || null;
      if (!categoryCh && typeof guild.channels.fetch === "function") {
        categoryCh = await guild.channels.fetch(current.categoryId).catch(() => null);
      }
      if (categoryCh && categoryCh.type !== ChannelType.GuildCategory) {
        categoryCh = null;
      }
    }
    if (!categoryCh && guild.channels?.cache) {
      categoryCh =
        guild.channels.cache.find(
          (ch: any) =>
            ch.type === ChannelType.GuildCategory &&
            typeof ch.name === "string" &&
            ch.name.toLocaleLowerCase("tr-TR").includes("özel odalar")
        ) || null;
    }
    if (!categoryCh && typeof guild.channels?.create === "function") {
      categoryCh = await guild.channels
        .create({
          name: "🔊 Özel Odalar",
          type: ChannelType.GuildCategory
        })
        .catch(() => null);
    }
    if (categoryCh) {
      current.categoryId = categoryCh.id;
    }

    let menuChannel: TextChannel | null = customTargetChannel || null;
    if (!menuChannel && current.menuChannelId) {
      let existingMenu: any = guild.channels.cache.get(current.menuChannelId) || null;
      if (!existingMenu && typeof guild.channels.fetch === "function") {
        existingMenu = await guild.channels.fetch(current.menuChannelId).catch(() => null);
      }
      if (existingMenu && "send" in existingMenu) {
        menuChannel = existingMenu as TextChannel;
      }
    }
    if (!menuChannel && guild.channels?.cache) {
      const foundMenu: any = guild.channels.cache.find(
        (ch: any) =>
          ch.type === ChannelType.GuildText &&
          (!current.categoryId || ch.parentId === current.categoryId) &&
          typeof ch.name === "string" &&
          ch.name.includes("menü")
      );
      if (foundMenu && "send" in foundMenu) {
        menuChannel = foundMenu as TextChannel;
      }
    }
    if (!menuChannel && typeof guild.channels?.create === "function") {
      const botId = this.client.user?.id || botMember?.id;
      const overwrites: any[] = [
        {
          id: guild.id,
          deny: [
            PermissionsBitField.Flags.SendMessages,
            PermissionsBitField.Flags.AddReactions,
            PermissionsBitField.Flags.CreatePublicThreads,
            PermissionsBitField.Flags.CreatePrivateThreads
          ]
        }
      ];
      if (botId) {
        overwrites.push({
          id: botId,
          allow: [
            PermissionsBitField.Flags.ViewChannel,
            PermissionsBitField.Flags.SendMessages,
            PermissionsBitField.Flags.AttachFiles,
            PermissionsBitField.Flags.ManageChannels,
            PermissionsBitField.Flags.ReadMessageHistory
          ]
        });
      }
      menuChannel = (await guild.channels
        .create({
          name: "📑--menü",
          type: ChannelType.GuildText,
          parent: current.categoryId || undefined,
          permissionOverwrites: overwrites
        })
        .catch(() => null)) as TextChannel | null;
    }

    if (!menuChannel || !("send" in menuChannel)) {
      return { ok: false, reason: "Menü metin kanalı bulunamadı veya oluşturulamadı." };
    }
    current.menuChannelId = menuChannel.id;

    let creatorVoice: any = null;
    if (current.creatorChannelId) {
      creatorVoice = await this.resolveChannel(guild, current.creatorChannelId);
    }
    if (!creatorVoice && guild.channels?.cache) {
      creatorVoice =
        guild.channels.cache.find(
          (ch: any) =>
            ch.type === ChannelType.GuildVoice &&
            (!current.categoryId || ch.parentId === current.categoryId) &&
            typeof ch.name === "string" &&
            ch.name.toLocaleLowerCase("tr-TR").includes("oda oluştur")
        ) || null;
    }
    if (!creatorVoice && typeof guild.channels?.create === "function") {
      creatorVoice = await guild.channels
        .create({
          name: "➕ | Oda Oluştur",
          type: ChannelType.GuildVoice,
          parent: current.categoryId || undefined
        })
        .catch(() => null);
    }
    if (creatorVoice) {
      current.creatorChannelId = creatorVoice.id;
    }

    if (!current.activeRooms) {
      current.activeRooms = {};
    }
    this.settingsByGuild.set(guild.id, current);
    const persisted = await this.persistSettings(guild.id);

    const panelContainer = await this.getPanelContainer(guild);
    try {
      await menuChannel.send(panelContainer.toReply());
    } catch {
      return { ok: false, reason: "Özel oda paneli menü kanalına gönderilemedi." };
    }

    return {
      ok: true,
      menuChannel,
      categoryId: current.categoryId || null,
      creatorChannelId: current.creatorChannelId || null,
      persisted
    };
  }

  private async resolveChannel(guild: Guild, channelId: string): Promise<VoiceBasedChannel | null> {
    let ch: any = guild.channels.cache.get(channelId) || null;
    if (!ch && typeof guild.channels.fetch === "function") {
      ch = await guild.channels.fetch(channelId).catch(() => null);
    }
    if (!ch || (typeof ch.isVoiceBased === "function" && !ch.isVoiceBased())) {
      return null;
    }
    return ch as VoiceBasedChannel;
  }

  public async createRoomForMember(
    guild: Guild,
    member: GuildMember,
    fallbackParentId?: string | null
  ): Promise<{ ok: true; channel: any; alreadyExisted: boolean } | { ok: false; reason: string }> {
    const settings = this.getSettings(guild.id);
    const activeRooms = settings.activeRooms ?? (settings.activeRooms = {});

    const existingRecord = this.findOwnerRoom(guild.id, member.id);
    if (existingRecord) {
      const existingCh = await this.resolveChannel(guild, existingRecord.channelId);
      if (existingCh) {
        return { ok: true, channel: existingCh, alreadyExisted: true };
      }
      delete activeRooms[existingRecord.channelId];
      await this.persistSettings(guild.id);
    }

    const cooldownKey = `${guild.id}:${member.id}`;
    const lastTs = this.userCooldowns.get(cooldownKey) || 0;
    const now = Date.now();
    if (now - lastTs < ROOM_COOLDOWN_MS) {
      return {
        ok: false,
        reason: "Lütfen yeni bir ses odası açmadan önce birkaç saniye bekleyiniz."
      };
    }

    let botMember = guild.members?.me || null;
    if (!botMember && guild.members && typeof guild.members.fetchMe === "function") {
      botMember = await guild.members.fetchMe().catch(() => null);
    }
    if (botMember && !botMember.permissions?.has(PermissionsBitField.Flags.ManageChannels)) {
      return {
        ok: false,
        reason: "Botun özel ses odası açabilmesi için 'Kanalları Yönet' yetkisi gerekir."
      };
    }

    let parentId: string | undefined = settings.categoryId || fallbackParentId || undefined;
    if (parentId) {
      let category: any = guild.channels.cache.get(parentId) || null;
      if (!category && typeof guild.channels.fetch === "function") {
        category = await guild.channels.fetch(parentId).catch(() => null);
      }
      if (!category || category.type !== ChannelType.GuildCategory) {
        parentId = undefined;
      }
    }

    const cleanName = (member.displayName || member.user?.username || "Üye")
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .trim()
      .slice(0, 24);
    const roomName = cleanName ? `${cleanName} Odası` : `Özel Oda`;

    const permissionOverwrites: any[] = [
      {
        id: member.id,
        allow: [
          PermissionsBitField.Flags.ViewChannel,
          PermissionsBitField.Flags.Connect,
          PermissionsBitField.Flags.Speak,
          PermissionsBitField.Flags.Stream,
          PermissionsBitField.Flags.MoveMembers
        ]
      }
    ];

    const botId = this.client.user?.id || botMember?.id;
    if (botId) {
      permissionOverwrites.push({
        id: botId,
        allow: [
          PermissionsBitField.Flags.ViewChannel,
          PermissionsBitField.Flags.Connect,
          PermissionsBitField.Flags.ManageChannels,
          PermissionsBitField.Flags.MoveMembers
        ]
      });
    }

    let createdChannel: any;
    try {
      createdChannel = await guild.channels.create({
        name: roomName,
        type: ChannelType.GuildVoice,
        parent: parentId,
        userLimit: settings.defaultUserLimit || 0,
        permissionOverwrites
      });
    } catch (err: any) {
      if (!parentId || err?.code === 50013) {
        return {
          ok: false,
          reason: "Özel ses odası oluşturulurken yetki veya sınır hatası oluştu."
        };
      }
      try {
        createdChannel = await guild.channels.create({
          name: roomName,
          type: ChannelType.GuildVoice,
          userLimit: settings.defaultUserLimit || 0,
          permissionOverwrites
        });
      } catch {
        return {
          ok: false,
          reason: "Özel ses odası oluşturulamadı."
        };
      }
    }

    this.userCooldowns.set(cooldownKey, now);
    activeRooms[createdChannel.id] = {
      channelId: createdChannel.id,
      ownerId: member.id,
      guildId: guild.id,
      createdAt: now
    };
    await this.persistSettings(guild.id);

    return { ok: true, channel: createdChannel, alreadyExisted: false };
  }

  private async deletePrivateRoom(guild: Guild, channelId: string, reason: string): Promise<boolean> {
    this.clearGraceTimer(channelId);
    const settings = this.getSettings(guild.id);
    if (settings.activeRooms && settings.activeRooms[channelId]) {
      delete settings.activeRooms[channelId];
      await this.persistSettings(guild.id);
    }

    const ch = await this.resolveChannel(guild, channelId);
    if (!ch) {
      return false;
    }

    try {
      await ch.delete(reason);
      return true;
    } catch {
      return false;
    }
  }

  private scheduleEmptyCleanup(guild: Guild, channelId: string): void {
    this.clearGraceTimer(channelId);
    const timer = setTimeout(async () => {
      this.pendingGraceTimers.delete(channelId);
      const ch = await this.resolveChannel(guild, channelId);
      if (!ch || (ch.members && ch.members.size === 0)) {
        await this.deletePrivateRoom(
          guild,
          channelId,
          "VedoGuard: Özel ses odası boş kaldığı için kapatıldı"
        );
      }
    }, EMPTY_GRACE_MS);

    if (typeof (timer as any).unref === "function") {
      (timer as any).unref();
    }
    this.pendingGraceTimers.set(channelId, timer);
  }

  public async cleanupOrphanRooms(guild: Guild): Promise<number> {
    const settings = this.getSettings(guild.id);
    const rooms = settings.activeRooms || {};
    let cleaned = 0;

    for (const roomId of Object.keys(rooms)) {
      const ch = await this.resolveChannel(guild, roomId);
      if (!ch) {
        delete rooms[roomId];
        cleaned++;
        continue;
      }
      if (ch.members && ch.members.size === 0) {
        await ch.delete("VedoGuard: Boş özel oda başlangıç temizliği").catch(() => {});
        delete rooms[roomId];
        cleaned++;
      }
    }

    if (cleaned > 0) {
      await this.persistSettings(guild.id);
    }
    return cleaned;
  }

  public async handleVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): Promise<void> {
    const guild = newState.guild || oldState.guild;
    if (!guild) {
      return;
    }

    const settings = this.getSettings(guild.id);

    if (oldState.channelId && oldState.channelId !== newState.channelId) {
      if (settings.activeRooms && settings.activeRooms[oldState.channelId]) {
        const leftChannel =
          oldState.channel || (await this.resolveChannel(guild, oldState.channelId));
        if (!leftChannel || (leftChannel.members && leftChannel.members.size === 0)) {
          await this.deletePrivateRoom(
            guild,
            oldState.channelId,
            "VedoGuard: Özel ses odası boşaldığı için silindi"
          );
        }
      }
    }

    if (newState.channelId && newState.channelId === settings.creatorChannelId) {
      if (newState.member && !newState.member.user?.bot) {
        this.clearGraceTimer(newState.channelId);
        const created = await this.createRoomForMember(
          guild,
          newState.member,
          newState.channel?.parentId
        );
        if (created.ok) {
          this.clearGraceTimer(created.channel.id);
          await newState.member.voice.setChannel(created.channel).catch(() => {});
        }
      }
    } else if (newState.channelId && settings.activeRooms?.[newState.channelId]) {
      this.clearGraceTimer(newState.channelId);
    }
  }

  public async getPanelContainer(guild?: Guild | null): Promise<VedoContainerBuilder> {
    let cardBuffer: Buffer | null = null;
    try {
      cardBuffer = await VedoThemeCard.generate({
        title: "ÖZEL ODA SİSTEMİ",
        greeting: "Merhaba Querencia Üyeleri,",
        subtitle:
          "Sunucumuzda kalabalık odalar yerine kendinize özel bir ses kanalı oluşturabilirsiniz! Oluşturduktan sonra aşağıdaki butonlarla odanızı kolayca yönetin.",
        accentColor: "#FFFFFF",
        watermark: "QUERENCIA",
        iconUrl: guild?.iconURL({ extension: "png", size: 128 }) || undefined,
        columns: 3,
        items: [
          {
            icon: "edit",
            title: "Oda İsim Ayarla",
            description: "Odan için kısa ve özel bir isim seç."
          },
          {
            icon: "plus",
            title: "Kullanıcı İzin Ver",
            description: "Belirli kişilerin girmesine izin ver."
          },
          {
            icon: "lock",
            title: "Odayı Kilitle / Aç",
            description: "İstediğinde kilitle veya herkese aç."
          },
          {
            icon: "info",
            title: "Oda Bilgisi",
            description: "Odan hakkında detaylı bilgi al."
          },
          {
            icon: "trash",
            title: "Odayı Sil",
            description: "Odanı kalıcı olarak sil."
          },
          {
            icon: "eye",
            title: "Odayı Gizle / Göster",
            description: "Odanın görünürlüğünü ayarla."
          },
          {
            icon: "ban",
            title: "Üye Yasakla",
            description: "İstemediğin kişiyi odadan yasakla."
          },
          {
            icon: "crown",
            title: "Sahipliği Devret",
            description: "Odanın sahipliğini başkasına ver."
          },
          {
            icon: "users",
            title: "Oda Limit Ayarla",
            description: "Odaya girecek kişi sayısını belirle."
          }
        ]
      });
    } catch {}

    const container = new VedoContainerBuilder().setAccentColor(VEDO_THEME_COLORS.white);
    if (cardBuffer) {
      container.setImageBuffer(cardBuffer, "vedo-oda-paneli.png");
    } else {
      container.addTextDisplay(
        `### Özel Oda Sistemi\n` +
        `› *Oda Oluştur ses kanalına katılarak özel odanızı açıp aşağıdaki butonlarla yönetebilirsiniz.*`
      );
    }

    return container
      .addActionRow([
        { type: 2, style: 2, custom_id: "vedo_room_rename_btn", emoji: { name: "✏️" } },
        { type: 2, style: 2, custom_id: "vedo_room_allow_btn", emoji: { name: "➕" } },
        { type: 2, style: 2, custom_id: "vedo_room_lock_btn", emoji: { name: "🔒" } },
        { type: 2, style: 2, custom_id: "vedo_room_info_btn", emoji: { name: "ℹ️" } },
        { type: 2, style: 2, custom_id: "vedo_room_delete_btn", emoji: { name: "🗑️" } }
      ])
      .addActionRow([
        { type: 2, style: 2, custom_id: "vedo_room_hide_btn", emoji: { name: "👁️" } },
        { type: 2, style: 2, custom_id: "vedo_room_ban_btn", emoji: { name: "⛔" } },
        { type: 2, style: 2, custom_id: "vedo_room_transfer_btn", emoji: { name: "👑" } },
        { type: 2, style: 2, custom_id: "vedo_room_limit_btn", emoji: { name: "👥" } }
      ])
      .setFooter("Made by Noz");
  }

  private getNoticeContainer(title: string, message: string, color: number = VEDO_THEME_COLORS.white): VedoContainerBuilder {
    return new VedoContainerBuilder()
      .setAccentColor(color)
      .addTextDisplay(`### ${title}\n› ${message}`)
      .addSeparator(true, 1)
      .setFooter("Made by Noz");
  }

  private async resolveOwnedRoomChannel(
    interaction: ButtonInteraction | ModalSubmitInteraction | UserSelectMenuInteraction
  ): Promise<{ guild: Guild; channel: any; record: IVedoPrivateRoomRecord } | null> {
    if (!interaction.guild) {
      return null;
    }
    const record = this.findOwnerRoom(interaction.guild.id, interaction.user.id);
    if (!record) {
      return null;
    }
    const ch = await this.resolveChannel(interaction.guild, record.channelId);
    if (!ch) {
      const settings = this.getSettings(interaction.guild.id);
      if (settings.activeRooms) {
        delete settings.activeRooms[record.channelId];
        await this.persistSettings(interaction.guild.id);
      }
      return null;
    }
    return { guild: interaction.guild, channel: ch, record };
  }

  public async handleButtonInteraction(interaction: ButtonInteraction): Promise<void> {
    if (!interaction.guild) {
      return;
    }

    if (interaction.customId === "vedo_room_create_btn") {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
      if (!member) {
        await interaction.editReply(
          this.getNoticeContainer("Hata", "*Sunucu üyesi doğrulanamadı.*", VEDO_THEME_COLORS.danger).toEditReply()
        );
        return;
      }

      const created = await this.createRoomForMember(interaction.guild, member);
      if (!created.ok) {
        await interaction.editReply(
          this.getNoticeContainer("Oda Oluşturulamadı", `*${created.reason}*`, VEDO_THEME_COLORS.danger).toEditReply()
        );
        return;
      }

      if (created.alreadyExisted) {
        if (member.voice?.channelId && member.voice.channelId !== created.channel.id) {
          await member.voice.setChannel(created.channel).catch(() => {});
        }
        await interaction.editReply(
          this.getNoticeContainer("Mevcut Özel Odanız", `**Oda:** <#${created.channel.id}>`).toEditReply()
        );
        return;
      }

      let moved = false;
      if (member.voice?.channelId) {
        moved = await member.voice
          .setChannel(created.channel)
          .then(() => true)
          .catch(() => false);
      }

      if (!moved) {
        this.scheduleEmptyCleanup(interaction.guild, created.channel.id);
      }

      const infoMsg = moved
        ? `**Odanız Oluşturuldu:** <#${created.channel.id}>\n› *Otomatik olarak yeni ses odanıza taşındınız.*`
        : `**Odanız Oluşturuldu:** <#${created.channel.id}>\n› *Lütfen 60 saniye içinde odaya katılınız; boş kalırsa otomatik kapanacaktır.*`;

      await interaction.editReply(this.getNoticeContainer("Özel Ses Odası Hazır", infoMsg).toEditReply());
      return;
    }

    const owned = await this.resolveOwnedRoomChannel(interaction);
    if (!owned) {
      const creatorId = this.getSettings(interaction.guild.id).creatorChannelId;
      const hint = creatorId
        ? `*Önce <#${creatorId}> ses kanalına katılarak kendi özel odanızı oluşturmalısınız.*`
        : `*Önce \`➕ | Oda Oluştur\` ses kanalına katılarak kendi özel odanızı oluşturmalısınız.*`;
      await interaction.reply(
        this.getNoticeContainer(
          "Aktif Odanız Yok",
          hint,
          VEDO_THEME_COLORS.warning
        ).toEphemeralReply()
      );
      return;
    }

    if (interaction.customId === "vedo_room_rename_btn") {
      const modal = new ModalBuilder()
        .setCustomId("vedo_room_modal_rename")
        .setTitle("Özel Oda Adını Değiştir");
      const nameInput = new TextInputBuilder()
        .setCustomId("vedo_room_field_name")
        .setLabel("Yeni Oda Adı")
        .setStyle(TextInputStyle.Short)
        .setPlaceholder("Örn: Toplantı Odası")
        .setRequired(true)
        .setMinLength(1)
        .setMaxLength(32);
      modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(nameInput));
      await interaction.showModal(modal);
      return;
    }

    if (interaction.customId === "vedo_room_limit_btn") {
      const modal = new ModalBuilder()
        .setCustomId("vedo_room_modal_limit")
        .setTitle("Özel Oda Kişi Limiti");
      const limitInput = new TextInputBuilder()
        .setCustomId("vedo_room_field_limit")
        .setLabel("Kişi Limiti (0 = Sınırsız, 1-99)")
        .setStyle(TextInputStyle.Short)
        .setPlaceholder("Örn: 5")
        .setRequired(true)
        .setMinLength(1)
        .setMaxLength(2);
      modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(limitInput));
      await interaction.showModal(modal);
      return;
    }

    if (interaction.customId === "vedo_room_lock_btn") {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const everyoneOw = owned.channel.permissionOverwrites?.cache?.get(owned.guild.id);
      const isCurrentlyLocked = Boolean(
        everyoneOw?.deny?.has?.(PermissionsBitField.Flags.Connect)
      );

      await owned.channel.permissionOverwrites.edit(
        interaction.user.id,
        { Connect: true, ViewChannel: true },
        { reason: "VedoGuard: Oda sahibi kilit izni" }
      );
      await owned.channel.permissionOverwrites.edit(
        owned.guild.id,
        { Connect: isCurrentlyLocked ? null : false },
        { reason: `VedoGuard: Oda ${isCurrentlyLocked ? "açıldı" : "kilitlendi"}` }
      );

      const statusText = isCurrentlyLocked
        ? `<#${owned.channel.id}> kilidi açıldı — **artık tüm üyeler katılabilir.**`
        : `<#${owned.channel.id}> kilitlendi — **yeni katılımlar kapatıldı.**`;

      await interaction.editReply(this.getNoticeContainer("Oda Kilit Durumu", statusText).toEditReply());
      return;
    }

    if (interaction.customId === "vedo_room_delete_btn") {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await this.deletePrivateRoom(
        owned.guild,
        owned.channel.id,
        `VedoGuard: Oda sahibi tarafından silindi (${interaction.user.id})`
      );
      await interaction.editReply(
        this.getNoticeContainer("Oda Silindi", "*Özel ses odanız kapatıldı ve silindi.*").toEditReply()
      );
      return;
    }

    if (interaction.customId === "vedo_room_hide_btn") {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const everyoneOw = owned.channel.permissionOverwrites?.cache?.get(owned.guild.id);
      const isCurrentlyHidden = Boolean(
        everyoneOw?.deny?.has?.(PermissionsBitField.Flags.ViewChannel)
      );

      await owned.channel.permissionOverwrites.edit(
        interaction.user.id,
        { ViewChannel: true, Connect: true },
        { reason: "VedoGuard: Oda sahibi görünürlük izni" }
      );
      await owned.channel.permissionOverwrites.edit(
        owned.guild.id,
        { ViewChannel: isCurrentlyHidden ? null : false },
        { reason: `VedoGuard: Oda ${isCurrentlyHidden ? "görünür yapıldı" : "gizlendi"}` }
      );

      const statusText = isCurrentlyHidden
        ? `<#${owned.channel.id}> artık **herkese görünür** durumda.`
        : `<#${owned.channel.id}> **gizlendi** — yalnızca izinli üyeler görebilir.`;

      await interaction.editReply(this.getNoticeContainer("Oda Görünürlüğü", statusText).toEditReply());
      return;
    }

    if (interaction.customId === "vedo_room_info_btn") {
      const everyoneOw = owned.channel.permissionOverwrites?.cache?.get(owned.guild.id);
      const isLocked = Boolean(everyoneOw?.deny?.has?.(PermissionsBitField.Flags.Connect));
      const isHidden = Boolean(everyoneOw?.deny?.has?.(PermissionsBitField.Flags.ViewChannel));
      const userLimit = owned.channel.userLimit || 0;
      const memberCollection = owned.channel.members;
      const memberCount = memberCollection?.size ?? 0;
      const memberList =
        memberCount > 0 && typeof memberCollection.map === "function"
          ? memberCollection
              .map((m: any) => `<@${m.id}>`)
              .slice(0, 15)
              .join(", ")
          : "`Odada kimse yok`";
      const createdSec = Math.floor((owned.record.createdAt || Date.now()) / 1000);

      const infoText =
        `**Oda:** <#${owned.channel.id}> (\`${owned.channel.name || owned.channel.id}\`)\n` +
        `› **Oda Sahibi:** <@${owned.record.ownerId}>\n` +
        `› **Kişi Limiti:** \`${userLimit === 0 ? "Sınırsız" : `${userLimit} Kişi`}\`\n` +
        `› **Kilit Durumu:** \`${isLocked ? "Kilitli" : "Herkese Açık"}\`  •  **Görünürlük:** \`${isHidden ? "Gizli" : "Görünür"}\`\n` +
        `› **Odadaki Üyeler (${memberCount}):** ${memberList}\n` +
        `› **Oluşturulma:** <t:${createdSec}:R>`;

      await interaction.reply(this.getNoticeContainer("Özel Oda Bilgisi", infoText).toEphemeralReply());
      return;
    }

    if (
      interaction.customId === "vedo_room_allow_btn" ||
      interaction.customId === "vedo_room_ban_btn" ||
      interaction.customId === "vedo_room_transfer_btn"
    ) {
      const modeMap: Record<
        string,
        { menuId: string; title: string; detail: string; placeholder: string }
      > = {
        vedo_room_allow_btn: {
          menuId: "vedo_room_user_allow",
          title: "Kullanıcıya İzin Ver",
          detail: `*<#${owned.channel.id}> odasına girmesine izin vereceğiniz üyeyi aşağıdan seçiniz.*`,
          placeholder: "İzin verilecek üyeyi seçiniz"
        },
        vedo_room_ban_btn: {
          menuId: "vedo_room_user_ban",
          title: "Odadan Üye Yasakla",
          detail: `*<#${owned.channel.id}> odasından yasaklayacağınız üyeyi aşağıdan seçiniz.*`,
          placeholder: "Yasaklanacak üyeyi seçiniz"
        },
        vedo_room_transfer_btn: {
          menuId: "vedo_room_user_transfer",
          title: "Oda Sahipliğini Devret",
          detail: `*<#${owned.channel.id}> odasının sahipliğini devredeceğiniz üyeyi aşağıdan seçiniz.*`,
          placeholder: "Yeni oda sahibini seçiniz"
        }
      };

      const cfg = modeMap[interaction.customId];
      const userMenu = new UserSelectMenuBuilder()
        .setCustomId(cfg.menuId)
        .setPlaceholder(cfg.placeholder)
        .setMinValues(1)
        .setMaxValues(1);

      const promptContainer = this.getNoticeContainer(cfg.title, cfg.detail).addSelectMenu(userMenu);
      await interaction.reply(promptContainer.toEphemeralReply());
    }
  }

  public async handleUserSelectInteraction(interaction: UserSelectMenuInteraction): Promise<void> {
    if (!interaction.guild) {
      return;
    }

    const owned = await this.resolveOwnedRoomChannel(interaction);
    if (!owned) {
      await interaction.update(
        this.getNoticeContainer(
          "Aktif Odanız Yok",
          "*İşlem yapmak için aktif bir özel ses odanız olmalıdır.*",
          VEDO_THEME_COLORS.warning
        ).toEditReply()
      );
      return;
    }

    const targetUserId = interaction.values?.[0];
    if (!targetUserId) {
      return;
    }

    if (targetUserId === interaction.user.id) {
      await interaction.update(
        this.getNoticeContainer(
          "Geçersiz Seçim",
          "*Bu işlemi kendi üzerinizde uygulayamazsınız.*",
          VEDO_THEME_COLORS.warning
        ).toEditReply()
      );
      return;
    }

    await interaction.deferUpdate();

    if (interaction.customId === "vedo_room_user_allow") {
      await owned.channel.permissionOverwrites.edit(
        targetUserId,
        { ViewChannel: true, Connect: true },
        { reason: `VedoGuard: Oda sahibi izin verdi (${interaction.user.id})` }
      );
      await interaction.editReply(
        this.getNoticeContainer(
          "Kullanıcıya İzin Verildi",
          `<@${targetUserId}> kullanıcısına <#${owned.channel.id}> odasını görme ve bağlanma izni tanımlandı.`
        ).toEditReply()
      );
      return;
    }

    if (interaction.customId === "vedo_room_user_ban") {
      if (targetUserId === this.client.user?.id) {
        await interaction.editReply(
          this.getNoticeContainer(
            "İşlem Engellendi",
            "*Botu özel odadan yasaklayamazsınız.*",
            VEDO_THEME_COLORS.danger
          ).toEditReply()
        );
        return;
      }

      await owned.channel.permissionOverwrites.edit(
        targetUserId,
        { Connect: false },
        { reason: `VedoGuard: Oda sahibi yasakladı (${interaction.user.id})` }
      );

      let targetMember: any = owned.guild.members?.cache?.get(targetUserId) || null;
      if (!targetMember && typeof owned.guild.members?.fetch === "function") {
        targetMember = await owned.guild.members.fetch(targetUserId).catch(() => null);
      }
      if (targetMember?.voice?.channelId === owned.channel.id && typeof targetMember.voice.disconnect === "function") {
        await targetMember.voice.disconnect("VedoGuard: Özel oda sahibi tarafından yasaklandı").catch(() => {});
      }

      await interaction.editReply(
        this.getNoticeContainer(
          "Üye Yasaklandı",
          `<@${targetUserId}> kullanıcısının <#${owned.channel.id}> odasına girişi kapatıldı.`
        ).toEditReply()
      );
      return;
    }

    if (interaction.customId === "vedo_room_user_transfer") {
      const targetUser = interaction.users?.get(targetUserId);
      if (targetUser?.bot || targetUserId === this.client.user?.id) {
        await interaction.editReply(
          this.getNoticeContainer(
            "Geçersiz Devir",
            "*Oda sahipliği bot hesaplarına devredilemez.*",
            VEDO_THEME_COLORS.danger
          ).toEditReply()
        );
        return;
      }

      if (this.findOwnerRoom(owned.guild.id, targetUserId)) {
        await interaction.editReply(
          this.getNoticeContainer(
            "Devir Yapılamadı",
            `*<@${targetUserId}> kullanıcısının zaten aktif bir özel odası bulunuyor.*`,
            VEDO_THEME_COLORS.warning
          ).toEditReply()
        );
        return;
      }

      owned.record.ownerId = targetUserId;
      await owned.channel.permissionOverwrites.edit(
        targetUserId,
        {
          ViewChannel: true,
          Connect: true,
          Speak: true,
          Stream: true,
          MoveMembers: true
        },
        { reason: `VedoGuard: Oda sahipliği devredildi (${interaction.user.id} -> ${targetUserId})` }
      );
      await this.persistSettings(owned.guild.id);

      await interaction.editReply(
        this.getNoticeContainer(
          "Sahiplik Devredildi",
          `<#${owned.channel.id}> odasının yeni sahibi <@${targetUserId}> olarak güncellendi.`
        ).toEditReply()
      );
    }
  }

  public async handleModalSubmit(interaction: ModalSubmitInteraction): Promise<void> {
    if (!interaction.guild) {
      return;
    }

    const owned = await this.resolveOwnedRoomChannel(interaction);
    if (!owned) {
      await interaction.reply(
        this.getNoticeContainer(
          "Aktif Odanız Yok",
          "*İşlem yapmak için aktif bir özel ses odanız olmalıdır.*",
          VEDO_THEME_COLORS.warning
        ).toEphemeralReply()
      );
      return;
    }

    if (interaction.customId === "vedo_room_modal_rename") {
      const newName = interaction.fields.getTextInputValue("vedo_room_field_name").trim().slice(0, 32);
      if (!newName) {
        await interaction.reply(
          this.getNoticeContainer("Geçersiz Ad", "*Oda adı boş bırakılamaz.*", VEDO_THEME_COLORS.danger).toEphemeralReply()
        );
        return;
      }

      await owned.channel.setName(newName, `VedoGuard: Oda sahibi adını değiştirdi (${interaction.user.id})`);
      await interaction.reply(
        this.getNoticeContainer("Oda Adı Güncellendi", `<#${owned.channel.id}> yeni adı: \`${newName}\``).toEphemeralReply()
      );
      return;
    }

    if (interaction.customId === "vedo_room_modal_limit") {
      const rawLimit = interaction.fields.getTextInputValue("vedo_room_field_limit").trim();
      if (!/^\d+$/.test(rawLimit)) {
        await interaction.reply(
          this.getNoticeContainer("Geçersiz Limit", "*Lütfen 0 ile 99 arasında bir tam sayı giriniz.*", VEDO_THEME_COLORS.danger).toEphemeralReply()
        );
        return;
      }

      const numericLimit = Number(rawLimit);
      if (numericLimit < 0 || numericLimit > 99) {
        await interaction.reply(
          this.getNoticeContainer("Geçersiz Limit", "*Kişi limiti 0 ile 99 arasında olmalıdır.*", VEDO_THEME_COLORS.danger).toEphemeralReply()
        );
        return;
      }

      await owned.channel.setUserLimit(numericLimit, `VedoGuard: Oda limiti güncellendi (${interaction.user.id})`);
      await interaction.reply(
        this.getNoticeContainer(
          "Oda Limiti Güncellendi",
          `<#${owned.channel.id}> kapasitesi: \`${numericLimit === 0 ? "Sınırsız" : `${numericLimit} Kişi`}\``
        ).toEphemeralReply()
      );
    }
  }
}
