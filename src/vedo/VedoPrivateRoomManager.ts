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
  TextInputBuilder,
  TextInputStyle,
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
          name: "➕ Oda Oluştur",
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
    const settings: IVedoPrivateRoomSettings = guild
      ? this.getSettings(guild.id)
      : { creatorChannelId: null, categoryId: null, defaultUserLimit: 0, activeRooms: {} };
    const creatorDisplay = settings.creatorChannelId
      ? `<#${settings.creatorChannelId}>`
      : "`Buton ile oluşturma aktif`";
    const categoryDisplay = settings.categoryId ? `<#${settings.categoryId}>` : "`Varsayılan`";
    const limitDisplay = settings.defaultUserLimit ? `${settings.defaultUserLimit} Kişi` : "Sınırsız";
    const activeCount = Object.keys(settings.activeRooms || {}).length;

    let cardBuffer: Buffer | null = null;
    try {
      cardBuffer = await VedoThemeCard.generate({
        title: "ÖZEL SES ODASI PANELİ",
        greeting: "Querencia Oda Sistemi,",
        subtitle: "Kendinize ait özel ses odası açın; adını, limitini ve kilit durumunu panelden anında yönetin.",
        accentColor: "#FFFFFF",
        watermark: "QUERENCIA",
        iconUrl: guild?.iconURL({ extension: "png", size: 128 }) || undefined,
        columns: 3,
        items: [
          {
            icon: "mic",
            title: "Oda Oluştur",
            description: "Oda Oluştur kanalına girin veya butona basın."
          },
          {
            icon: "settings",
            title: "İsim Değiştir",
            description: "Özel odanızın adını anında düzenleyin."
          },
          {
            icon: "users",
            title: "Limit Ayarla",
            description: "Oda kapasitesini 0-99 arası belirleyin."
          },
          {
            icon: "lock",
            title: "Kilitle / Aç",
            description: "Odaya girişleri kapatın veya herkese açın."
          },
          {
            icon: "trash",
            title: "Odayı Sil",
            description: "Kendi özel odanızı tek tıkla sonlandırın."
          },
          {
            icon: "clock",
            title: "Otomatik Silme",
            description: `Boşalan odalar kapanır (${activeCount} aktif oda).`
          }
        ]
      });
    } catch {}

    const container = new VedoContainerBuilder().setAccentColor(VEDO_THEME_COLORS.white);
    if (cardBuffer) {
      container.setImageBuffer(cardBuffer, "vedo-oda-paneli.png");
    }

    return container
      .addTextDisplay(
        `› **Giriş Kanalı:** ${creatorDisplay}  •  **Kategori:** ${categoryDisplay}  •  **Varsayılan Limit:** \`${limitDisplay}\`\n` +
        `› *Odanız açıldığında kontrol butonlarını yalnızca oda sahibi kullanabilir.*`
      )
      .addSeparator(true, 1)
      .addActionRow([
        { type: 2, style: 2, label: "Oda Oluştur", custom_id: "vedo_room_create_btn" },
        { type: 2, style: 2, label: "İsim Değiştir", custom_id: "vedo_room_rename_btn" },
        { type: 2, style: 2, label: "Limit Ayarla", custom_id: "vedo_room_limit_btn" },
        { type: 2, style: 2, label: "Kilitle / Aç", custom_id: "vedo_room_lock_btn" },
        { type: 2, style: 2, label: "Odayı Sil", custom_id: "vedo_room_delete_btn" }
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
    interaction: ButtonInteraction | ModalSubmitInteraction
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
      await interaction.reply(
        this.getNoticeContainer(
          "Aktif Odanız Yok",
          "*Önce `Oda Oluştur` butonunu kullanarak kendi özel odanızı açmalısınız.*",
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
