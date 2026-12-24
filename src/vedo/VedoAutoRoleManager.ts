import {
  ButtonInteraction,
  Guild,
  GuildMember,
  MessageFlags,
  MessageReaction,
  PartialMessageReaction,
  PartialUser,
  PermissionsBitField,
  Role,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
  StringSelectMenuOptionBuilder,
  User
} from "discord.js";
import { IVedoAutoRoleSettings, IVedoReactionRoleBinding, VedoDatabase } from "./VedoDatabase";
import { VedoContainerBuilder, VEDO_THEME_COLORS } from "./VedoContainerBuilder";
import { VedoThemeCard } from "./VedoThemeCard";

const MAX_AUTO_ROLES = 25;
const MAX_REACTION_BINDINGS = 50;
const ROLE_COOLDOWN_MS = 1500;
const CRITICAL_ROLE_PERMISSIONS = [
  PermissionsBitField.Flags.Administrator,
  PermissionsBitField.Flags.ManageGuild,
  PermissionsBitField.Flags.ManageRoles,
  PermissionsBitField.Flags.ManageChannels,
  PermissionsBitField.Flags.ManageWebhooks,
  PermissionsBitField.Flags.BanMembers,
  PermissionsBitField.Flags.KickMembers,
  PermissionsBitField.Flags.MentionEveryone
];

export class VedoAutoRoleManager {
  private settingsByGuild: Map<string, IVedoAutoRoleSettings> = new Map();
  private userCooldowns: Map<string, number> = new Map();

  public loadSettings(guildId: string, settings?: IVedoAutoRoleSettings | null): void {
    if (
      settings &&
      (Array.isArray(settings.roleIds) ||
        Array.isArray(settings.reactionBindings) ||
        typeof settings.removeRoleId === "string")
    ) {
      const validBindings = Array.isArray(settings.reactionBindings)
        ? settings.reactionBindings.filter(
            (item) =>
              item &&
              typeof item.messageId === "string" &&
              typeof item.channelId === "string" &&
              typeof item.emojiKey === "string" &&
              typeof item.emojiDisplay === "string" &&
              typeof item.roleId === "string"
          )
        : [];
      this.settingsByGuild.set(guildId, {
        roleIds: Array.isArray(settings.roleIds) ? [...new Set(settings.roleIds)] : [],
        removeRoleId: typeof settings.removeRoleId === "string" ? settings.removeRoleId : null,
        panelTitle: settings.panelTitle,
        panelDescription: settings.panelDescription,
        reactionBindings: validBindings
      });
    } else {
      this.settingsByGuild.delete(guildId);
    }
  }

  public getSettings(guildId: string): IVedoAutoRoleSettings {
    const existing = this.settingsByGuild.get(guildId);
    if (existing) {
      if (!Array.isArray(existing.reactionBindings)) {
        existing.reactionBindings = [];
      }
      return existing;
    }
    const empty: IVedoAutoRoleSettings = { roleIds: [], reactionBindings: [] };
    this.settingsByGuild.set(guildId, empty);
    return empty;
  }

  private async persistSettings(guildId: string): Promise<boolean> {
    const current = this.getSettings(guildId);
    return await VedoDatabase.saveAutoRoleSettings(guildId, current);
  }

  public validateRoleSafety(
    guild: Guild,
    role: Role
  ): { ok: true } | { ok: false; reason: string } {
    if (!role || role.id === guild.id || role.managed) {
      return {
        ok: false,
        reason: "@everyone veya bot/entegrasyon rolleri otomatik rol paneline eklenemez."
      };
    }

    if (!role.editable) {
      return {
        ok: false,
        reason: "Botun rolü bu rolden düşük olduğu için otomatik rol verilemez."
      };
    }

    if (role.permissions && typeof role.permissions.has === "function") {
      const hasDangerPerm = CRITICAL_ROLE_PERMISSIONS.some((flag) => role.permissions.has(flag));
      if (hasDangerPerm) {
        return {
          ok: false,
          reason: "Yönetici veya kritik moderasyon yetkisi içeren roller otomatik rol paneline eklenemez."
        };
      }
    }

    return { ok: true };
  }

  public async addRole(
    guild: Guild,
    role: Role
  ): Promise<{ ok: true; persisted: boolean; count: number } | { ok: false; reason: string }> {
    const safety = this.validateRoleSafety(guild, role);
    if (!safety.ok) {
      return safety;
    }

    const current = this.getSettings(guild.id);
    if (current.roleIds.includes(role.id)) {
      return { ok: false, reason: "Bu rol zaten otomatik rol listesinde kayıtlı." };
    }

    if (current.roleIds.length >= MAX_AUTO_ROLES) {
      return {
        ok: false,
        reason: `Tek panelde en fazla ${MAX_AUTO_ROLES} adet otomatik rol tanımlanabilir.`
      };
    }

    current.roleIds.push(role.id);
    this.settingsByGuild.set(guild.id, current);
    const persisted = await this.persistSettings(guild.id);
    return { ok: true, persisted, count: current.roleIds.length };
  }

  public async removeRole(
    guildId: string,
    roleId: string
  ): Promise<{ ok: true; persisted: boolean; count: number } | { ok: false; reason: string }> {
    const current = this.getSettings(guildId);
    if (!current.roleIds.includes(roleId)) {
      return { ok: false, reason: "Belirtilen rol otomatik rol listesinde bulunamadı." };
    }

    current.roleIds = current.roleIds.filter((id) => id !== roleId);
    this.settingsByGuild.set(guildId, current);
    const persisted = await this.persistSettings(guildId);
    return { ok: true, persisted, count: current.roleIds.length };
  }

  public async setRemoveRole(
    guild: Guild,
    role: Role | null
  ): Promise<
    | { ok: true; persisted: boolean; removeRoleId: string | null }
    | { ok: false; reason: string }
  > {
    if (role) {
      const safety = this.validateRoleSafety(guild, role);
      if (!safety.ok) {
        return safety;
      }
    }

    const current = this.getSettings(guild.id);
    current.removeRoleId = role ? role.id : null;
    this.settingsByGuild.set(guild.id, current);
    const persisted = await this.persistSettings(guild.id);
    return { ok: true, persisted, removeRoleId: current.removeRoleId };
  }

  public async setPanelMetadata(
    guildId: string,
    title?: string,
    description?: string
  ): Promise<boolean> {
    const current = this.getSettings(guildId);
    if (title !== undefined) {
      current.panelTitle = title.trim().slice(0, 64) || undefined;
    }
    if (description !== undefined) {
      current.panelDescription = description.trim().slice(0, 200) || undefined;
    }
    this.settingsByGuild.set(guildId, current);
    return await this.persistSettings(guildId);
  }

  public async getListContainer(guild: Guild): Promise<VedoContainerBuilder> {
    const current = this.getSettings(guild.id);
    const validRoleIds = current.roleIds.filter((id) => guild.roles.cache.has(id));
    const roleMentions =
      validRoleIds.length > 0
        ? validRoleIds.map((id) => `<@&${id}>`).join("  •  ")
        : "`Henüz otomatik rol eklenmedi`";

    let cardBuffer: Buffer | null = null;
    try {
      cardBuffer = await VedoThemeCard.generate({
        title: "OTOMATİK ROL LİSTESİ",
        greeting: "Querencia Rol Sistemi,",
        subtitle: "Üyelerin panel üzerinden tek tıkla alıp bırakabileceği aktif otomatik roller.",
        accentColor: "#FFFFFF",
        watermark: "QUERENCIA",
        iconUrl: guild.iconURL({ extension: "png", size: 128 }) || undefined,
        columns: 2,
        items: [
          {
            icon: "list",
            title: "Kayıtlı Rol Sayısı",
            description: `${validRoleIds.length} / ${MAX_AUTO_ROLES} rol`
          },
          {
            icon: "settings",
            title: "Görünüm Modu",
            description: validRoleIds.length <= 5 ? "Tek Tık Butonlar" : "Açılır Seçim Menüsü"
          }
        ]
      });
    } catch {}

    const container = new VedoContainerBuilder().setAccentColor(VEDO_THEME_COLORS.white);
    if (cardBuffer) {
      container.setImageBuffer(cardBuffer, "vedo-otorol-liste.png");
    }

    const removeRoleMention =
      current.removeRoleId && guild.roles.cache.has(current.removeRoleId)
        ? `<@&${current.removeRoleId}>`
        : "`Tanımlanmadı`";

    return container
      .addTextDisplay(
        `### Tanımlı Otomatik Roller (${validRoleIds.length})\n` +
        `› ${roleMentions}\n` +
        `› **Alınacak Rol:** ${removeRoleMention}\n` +
        `› *Yeni rol eklemek için \`/otorol ekle\`, alınacak rol için \`/otorol alinacak-rol\`, paneli kurmak için \`/otorol kur\` kullanınız.*`
      )
      .addSeparator(true, 1)
      .setFooter("Made by Noz");
  }

  public async getPanelContainer(
    guild: Guild,
    customTitle?: string
  ): Promise<VedoContainerBuilder> {
    const current = this.getSettings(guild.id);
    const roles: Role[] = [];
    for (const roleId of current.roleIds) {
      const role = guild.roles.cache.get(roleId);
      if (role && this.validateRoleSafety(guild, role).ok) {
        roles.push(role);
      }
    }

    const panelTitle = customTitle?.trim() || current.panelTitle || "OTOMATİK ROL ALMA PANELİ";
    const panelSubtitle =
      current.panelDescription ||
      "Sunucu içi bildirim, etkinlik ve kategori rollerini aşağıdaki alandan alıp bırakabilirsiniz.";

    const cardItems =
      roles.length > 0
        ? roles.slice(0, 6).map((role) => ({
            icon: "check" as const,
            title: role.name,
            description: "Almak veya bırakmak için seçin"
          }))
        : [
            {
              icon: "info" as const,
              title: "Rol Bekleniyor",
              description: "Henüz rol eklenmedi (/otorol ekle)"
            },
            {
              icon: "settings" as const,
              title: "Kolay Yönetim",
              description: "Rolleri seçip /otorol kur çalıştırın"
            }
          ];

    let cardBuffer: Buffer | null = null;
    try {
      cardBuffer = await VedoThemeCard.generate({
        title: panelTitle,
        greeting: "Querencia Otomatik Rol,",
        subtitle: panelSubtitle,
        accentColor: "#FFFFFF",
        watermark: "QUERENCIA",
        iconUrl: guild.iconURL({ extension: "png", size: 128 }) || undefined,
        columns: cardItems.length <= 4 ? 2 : 3,
        items: cardItems
      });
    } catch {}

    const container = new VedoContainerBuilder().setAccentColor(VEDO_THEME_COLORS.white);
    if (cardBuffer) {
      container.setImageBuffer(cardBuffer, "vedo-otorol-panel.png");
    }

    const roleLines =
      roles.length > 0
        ? roles.map((r) => `• <@&${r.id}>`).join("  ")
        : "`Panelde henüz aktif rol bulunmuyor.`";

    const removeRoleLine =
      current.removeRoleId && guild.roles.cache.has(current.removeRoleId)
        ? `› **Alınacak Rol:** <@&${current.removeRoleId}>\n`
        : "";

    container
      .addTextDisplay(
        `› **Seçilebilir Roller (${roles.length}):** ${roleLines}\n` +
        removeRoleLine +
        `› *İstediğiniz role tıkladığınızda rol tanımlanır; üzerinizdeyse otomatik geri alınır.*`
      )
      .addSeparator(true, 1)
      .setFooter("Made by Noz");

    if (roles.length >= 1 && roles.length <= 5) {
      container.addActionRow(
        roles.map((role) => ({
          type: 2,
          style: 2,
          label: role.name.slice(0, 80),
          custom_id: `vedo_autorol_toggle_${role.id}`
        }))
      );
    } else if (roles.length > 5) {
      const selectMenu = new StringSelectMenuBuilder()
        .setCustomId("vedo_autorol_select")
        .setPlaceholder("Almak veya bırakmak istediğiniz rolü seçiniz")
        .setMinValues(1)
        .setMaxValues(1)
        .addOptions(
          roles.slice(0, MAX_AUTO_ROLES).map((role) =>
            new StringSelectMenuOptionBuilder()
              .setLabel(role.name.slice(0, 100))
              .setValue(role.id)
              .setDescription(`@${role.name} rolünü al veya bırak`.slice(0, 100))
          )
        );
      container.addSelectMenu(selectMenu);
    }

    return container;
  }

  private buildNoticeContainer(title: string, detail: string, color: number = VEDO_THEME_COLORS.white): VedoContainerBuilder {
    return new VedoContainerBuilder()
      .setAccentColor(color)
      .addTextDisplay(`### ${title}\n› ${detail}`)
      .addSeparator(true, 1)
      .setFooter("Made by Noz");
  }

  private async toggleRoleForMember(
    interaction: ButtonInteraction | StringSelectMenuInteraction,
    roleId: string
  ): Promise<void> {
    if (!interaction.guild) {
      return;
    }

    const settings = this.getSettings(interaction.guild.id);
    if (!settings.roleIds.includes(roleId)) {
      await interaction.reply(
        this.buildNoticeContainer(
          "Rol Artık Aktif Değil",
          "*Bu rol yönetici tarafından otomatik rol panelinden kaldırılmış.*",
          VEDO_THEME_COLORS.danger
        ).toEphemeralReply()
      );
      return;
    }

    const cooldownKey = `${interaction.guild.id}:${interaction.user.id}`;
    const lastTs = this.userCooldowns.get(cooldownKey);
    const now = Date.now();
    if (lastTs !== undefined && now >= lastTs && now - lastTs < ROLE_COOLDOWN_MS) {
      await interaction.reply(
        this.buildNoticeContainer(
          "Çok Hızlı İşlem",
          "*Lütfen tekrar rol seçmeden önce 1-2 saniye bekleyiniz.*",
          VEDO_THEME_COLORS.warning
        ).toEphemeralReply()
      );
      return;
    }
    this.userCooldowns.set(cooldownKey, now);

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const role = await this.resolveSafeRole(interaction.guild, roleId);

    if (!role) {
      await interaction.editReply(
        this.buildNoticeContainer(
          "Rol İşlenemedi",
          "*Bu rol sunucudan silinmiş veya botun yetki hiyerarşisinin dışında kalmış.*",
          VEDO_THEME_COLORS.danger
        ).toEditReply()
      );
      return;
    }

    const member: GuildMember | null = await interaction.guild.members
      .fetch(interaction.user.id)
      .catch(() => null);
    if (!member) {
      await interaction.editReply(
        this.buildNoticeContainer(
          "Üye Bulunamadı",
          "*Sunucu üyelik bilginiz doğrulanamadı.*",
          VEDO_THEME_COLORS.danger
        ).toEditReply()
      );
      return;
    }

    const hasRole = member.roles.cache.has(role.id);
    try {
      if (hasRole) {
        await member.roles.remove(role, "VedoGuard: Otomatik rol panelinden bırakıldı");
        await interaction.editReply(
          this.buildNoticeContainer(
            "Rol Alındı",
            `<@&${role.id}> rolü üzerinizden kaldırıldı.`
          ).toEditReply()
        );
      } else {
        await member.roles.add(role, "VedoGuard: Otomatik rol panelinden alındı");
        const removedUnreg = await this.removeConfiguredRoleFromMember(
          interaction.guild,
          member,
          role.id
        );
        const removedNote = removedUnreg
          ? ` (<@&${removedUnreg.id}> rolü üzerinizden alındı.)`
          : "";
        await interaction.editReply(
          this.buildNoticeContainer(
            "Rol Verildi",
            `<@&${role.id}> rolü başarıyla hesabınıza tanımlandı.${removedNote}`
          ).toEditReply()
        );
      }
    } catch {
      await interaction.editReply(
        this.buildNoticeContainer(
          "Yetki Hatası",
          "*Botun bu rolü yönetme yetkisi eksik veya rol hiyerarşisi yetersiz.*",
          VEDO_THEME_COLORS.danger
        ).toEditReply()
      );
    }
  }

  public async handleButtonInteraction(interaction: ButtonInteraction): Promise<void> {
    const roleId = interaction.customId.replace("vedo_autorol_toggle_", "");
    await this.toggleRoleForMember(interaction, roleId);
  }

  public async handleSelectMenuInteraction(interaction: StringSelectMenuInteraction): Promise<void> {
    if (interaction.customId !== "vedo_autorol_select") {
      return;
    }
    const selectedRoleId = interaction.values?.[0];
    if (!selectedRoleId) {
      return;
    }
    await this.toggleRoleForMember(interaction, selectedRoleId);
  }

  private async resolveSafeRole(guild: Guild, roleId: string): Promise<Role | null> {
    let role: Role | null = guild.roles.cache.get(roleId) || null;
    if (!role && typeof guild.roles.fetch === "function") {
      role = await guild.roles.fetch(roleId).catch(() => null);
    }
    if (!role || !this.validateRoleSafety(guild, role).ok) {
      return null;
    }
    return role;
  }

  private async removeConfiguredRoleFromMember(
    guild: Guild,
    member: GuildMember,
    assignedRoleId: string
  ): Promise<Role | null> {
    const removeRoleId = this.getSettings(guild.id).removeRoleId;
    if (!removeRoleId || removeRoleId === assignedRoleId) {
      return null;
    }
    if (!member.roles.cache.has(removeRoleId)) {
      return null;
    }
    const roleToRemove = await this.resolveSafeRole(guild, removeRoleId);
    if (!roleToRemove) {
      return null;
    }
    try {
      await member.roles.remove(
        roleToRemove,
        "VedoGuard: Otomatik rol alındığı için tanımlı alınacak rol kaldırıldı"
      );
      return roleToRemove;
    } catch {
      return null;
    }
  }

  public parseMessageReference(
    guildId: string,
    input: string,
    fallbackChannelId: string
  ): { ok: true; channelId: string; messageId: string } | { ok: false; reason: string } {
    const trimmed = input.trim();
    const linkMatch = trimmed.match(/discord(?:app)?\.com\/channels\/(\d+)\/(\d+)\/(\d+)/i);
    if (linkMatch) {
      if (linkMatch[1] !== guildId) {
        return { ok: false, reason: "Girilen mesaj bağlantısı bu sunucuya ait değil." };
      }
      return { ok: true, channelId: linkMatch[2], messageId: linkMatch[3] };
    }

    const pairMatch = trimmed.match(/^(\d{15,22})[-/](\d{15,22})$/);
    if (pairMatch) {
      return { ok: true, channelId: pairMatch[1], messageId: pairMatch[2] };
    }

    if (/^\d{15,22}$/.test(trimmed)) {
      return { ok: true, channelId: fallbackChannelId, messageId: trimmed };
    }

    return {
      ok: false,
      reason: "Geçerli bir mesaj bağlantısı (Mesaj Bağlantısını Kopyala) veya mesaj ID'si giriniz."
    };
  }

  public parseEmojiInput(
    rawEmoji: string
  ): { ok: true; key: string; display: string; reactTarget: string } | { ok: false; reason: string } {
    const trimmed = rawEmoji.trim();
    if (!trimmed) {
      return { ok: false, reason: "Lütfen geçerli bir emoji giriniz." };
    }

    const customMatch = trimmed.match(/^<(a)?:([a-zA-Z0-9_]+):(\d{15,22})>$/);
    if (customMatch) {
      return {
        ok: true,
        key: customMatch[3],
        display: trimmed,
        reactTarget: customMatch[3]
      };
    }

    if (/^\d{15,22}$/.test(trimmed)) {
      return {
        ok: true,
        key: trimmed,
        display: trimmed,
        reactTarget: trimmed
      };
    }

    if (/^:[a-zA-Z0-9_]+:$/.test(trimmed)) {
      return {
        ok: false,
        reason:
          "`:emoji:` metni yerine Discord emoji seçicisinden gerçek emojiyi (ör. 🔥 veya sunucu emojisi) giriniz."
      };
    }

    const normalizedKey = trimmed.replace(/\uFE0F/g, "");
    if (!normalizedKey || /^[a-zA-Z0-9_\s-]+$/.test(normalizedKey)) {
      return {
        ok: false,
        reason: "Geçersiz emoji formatı. Standart emoji (ör. 🔥) veya sunucu özel emojisi kullanınız."
      };
    }

    return {
      ok: true,
      key: normalizedKey,
      display: trimmed,
      reactTarget: trimmed
    };
  }

  private extractReactionEmojiKey(emoji: { id?: string | null; name?: string | null }): string | null {
    if (emoji.id) {
      return String(emoji.id);
    }
    if (emoji.name) {
      return emoji.name.replace(/\uFE0F/g, "");
    }
    return null;
  }

  public async addReactionBinding(
    guild: Guild,
    params: {
      channelId: string;
      messageId: string;
      emojiInput: string;
      role: Role;
    }
  ): Promise<
    | { ok: true; persisted: boolean; binding: IVedoReactionRoleBinding; reactedByBot: boolean }
    | { ok: false; reason: string }
  > {
    const safety = this.validateRoleSafety(guild, params.role);
    if (!safety.ok) {
      return safety;
    }

    const emojiParsed = this.parseEmojiInput(params.emojiInput);
    if (!emojiParsed.ok) {
      return emojiParsed;
    }

    const current = this.getSettings(guild.id);
    const bindings = current.reactionBindings || [];
    if (bindings.some((b) => b.messageId === params.messageId && b.emojiKey === emojiParsed.key)) {
      return {
        ok: false,
        reason: "Bu mesajda aynı emoji zaten bir role bağlı. Önce çıkarıp yeniden ekleyebilirsiniz."
      };
    }

    if (bindings.length >= MAX_REACTION_BINDINGS) {
      return {
        ok: false,
        reason: `En fazla ${MAX_REACTION_BINDINGS} adet tepki rolü eşleşmesi tanımlanabilir.`
      };
    }

    let targetChannel: any = guild.channels.cache.get(params.channelId) || null;
    if (!targetChannel && typeof guild.channels.fetch === "function") {
      targetChannel = await guild.channels.fetch(params.channelId).catch(() => null);
    }
    if (!targetChannel || !targetChannel.messages || typeof targetChannel.messages.fetch !== "function") {
      return { ok: false, reason: "Hedef metin kanalı bulunamadı." };
    }

    const targetMessage = await targetChannel.messages.fetch(params.messageId).catch(() => null);
    if (!targetMessage) {
      return {
        ok: false,
        reason: "Belirtilen mesaj bu kanalda bulunamadı veya botun mesaj geçmişini görme yetkisi yok."
      };
    }

    let reactedByBot = false;
    let reactFailed = false;
    if (typeof targetMessage.react === "function") {
      try {
        await targetMessage.react(emojiParsed.reactTarget);
        reactedByBot = true;
      } catch {
        reactFailed = true;
      }
    }

    const alreadyOnMessage = Boolean(
      targetMessage.reactions?.cache?.some(
        (r: any) => r?.emoji && this.extractReactionEmojiKey(r.emoji) === emojiParsed.key
      )
    );
    if (reactFailed && !alreadyOnMessage) {
      return {
        ok: false,
        reason:
          "Mesaja tepki eklenemedi. Botun tepki ekleme yetkisini kontrol edin veya geçerli bir emoji seçin."
      };
    }

    const binding: IVedoReactionRoleBinding = {
      messageId: params.messageId,
      channelId: params.channelId,
      emojiKey: emojiParsed.key,
      emojiDisplay: emojiParsed.display,
      roleId: params.role.id
    };

    bindings.push(binding);
    current.reactionBindings = bindings;
    this.settingsByGuild.set(guild.id, current);
    const persisted = await this.persistSettings(guild.id);
    return { ok: true, persisted, binding, reactedByBot };
  }

  public async removeReactionBinding(
    guildId: string,
    messageId: string,
    emojiInput: string
  ): Promise<{ ok: true; persisted: boolean; remainingCount: number } | { ok: false; reason: string }> {
    const emojiParsed = this.parseEmojiInput(emojiInput);
    if (!emojiParsed.ok) {
      return emojiParsed;
    }

    const current = this.getSettings(guildId);
    const bindings = current.reactionBindings || [];
    const nextBindings = bindings.filter(
      (b) => !(b.messageId === messageId && b.emojiKey === emojiParsed.key)
    );

    if (nextBindings.length === bindings.length) {
      return { ok: false, reason: "Bu mesaja ve emojiye ait kayıtlı bir tepki rolü bulunamadı." };
    }

    current.reactionBindings = nextBindings;
    this.settingsByGuild.set(guildId, current);
    const persisted = await this.persistSettings(guildId);
    return { ok: true, persisted, remainingCount: nextBindings.length };
  }

  public async getReactionListContainer(guild: Guild): Promise<VedoContainerBuilder> {
    const current = this.getSettings(guild.id);
    const validBindings = (current.reactionBindings || []).filter((b) =>
      guild.roles.cache.has(b.roleId)
    );

    const lines =
      validBindings.length > 0
        ? validBindings
            .slice(0, 15)
            .map(
              (b) =>
                `› ${b.emojiDisplay} → <@&${b.roleId}> • <#${b.channelId}> ([Mesaja Git](https://discord.com/channels/${guild.id}/${b.channelId}/${b.messageId}))`
            )
            .join("\n")
        : "› `Henüz tepkiye bağlı rol eklenmedi.`";

    const extraNote =
      validBindings.length > 15
        ? `\n› *...ve ${validBindings.length - 15} eşleşme daha.*`
        : "";

    let cardBuffer: Buffer | null = null;
    try {
      cardBuffer = await VedoThemeCard.generate({
        title: "TEPKİ ROLÜ EŞLEŞMELERİ",
        greeting: "Querencia Tepki Rolü,",
        subtitle: "Mesajlara bırakılan tepkilere tıklandığında otomatik verilen ve kaldırılan roller.",
        accentColor: "#FFFFFF",
        watermark: "QUERENCIA",
        iconUrl: guild.iconURL({ extension: "png", size: 128 }) || undefined,
        columns: 2,
        items: [
          {
            icon: "bolt",
            title: "Aktif Eşleşme",
            description: `${validBindings.length} / ${MAX_REACTION_BINDINGS} tepki rolü`
          },
          {
            icon: "list",
            title: "Çalışma Mantığı",
            description: "Tepki Ekle: Ver • Kaldır: Geri Al"
          }
        ]
      });
    } catch {}

    const container = new VedoContainerBuilder().setAccentColor(VEDO_THEME_COLORS.white);
    if (cardBuffer) {
      container.setImageBuffer(cardBuffer, "vedo-otorol-tepki.png");
    }

    return container
      .addTextDisplay(
        `### Tanımlı Tepki Rolleri (${validBindings.length})\n` +
        `${lines}${extraNote}\n` +
        `› *Yeni eşleşme eklemek için \`/otorol tepki-ekle\` komutunu kullanabilirsiniz.*`
      )
      .addSeparator(true, 1)
      .setFooter("Made by Noz");
  }

  public async handleMessageReactionAdd(
    reaction: MessageReaction | PartialMessageReaction,
    user: User | PartialUser
  ): Promise<void> {
    await this.processReactionRoleChange(reaction, user, "add");
  }

  public async handleMessageReactionRemove(
    reaction: MessageReaction | PartialMessageReaction,
    user: User | PartialUser
  ): Promise<void> {
    await this.processReactionRoleChange(reaction, user, "remove");
  }

  private async processReactionRoleChange(
    reaction: MessageReaction | PartialMessageReaction,
    user: User | PartialUser,
    action: "add" | "remove"
  ): Promise<void> {
    if (user.bot) {
      return;
    }

    let resolvedReaction: MessageReaction | PartialMessageReaction = reaction;
    if (resolvedReaction.partial && typeof resolvedReaction.fetch === "function") {
      try {
        resolvedReaction = await resolvedReaction.fetch();
      } catch {
        return;
      }
    }

    const guild = resolvedReaction.message?.guild;
    if (!guild) {
      return;
    }

    const emojiKey = this.extractReactionEmojiKey(resolvedReaction.emoji);
    if (!emojiKey) {
      return;
    }

    const settings = this.getSettings(guild.id);
    const binding = settings.reactionBindings?.find(
      (b) => b.messageId === resolvedReaction.message.id && b.emojiKey === emojiKey
    );
    if (!binding) {
      return;
    }

    const cooldownKey = `${guild.id}:${user.id}:reaction:${action}:${binding.roleId}`;
    const lastTs = this.userCooldowns.get(cooldownKey);
    const now = Date.now();
    if (lastTs !== undefined && now >= lastTs && now - lastTs < ROLE_COOLDOWN_MS) {
      return;
    }
    this.userCooldowns.set(cooldownKey, now);

    const role = await this.resolveSafeRole(guild, binding.roleId);
    if (!role) {
      return;
    }

    const member: GuildMember | null = await guild.members.fetch(user.id).catch(() => null);
    if (!member) {
      return;
    }

    try {
      const hasRole = member.roles.cache.has(role.id);
      if (action === "add") {
        if (!hasRole) {
          await member.roles.add(role, "VedoGuard: Mesaj tepkisiyle otomatik rol verildi");
        }
        await this.removeConfiguredRoleFromMember(guild, member, role.id);
      } else if (action === "remove" && hasRole) {
        await member.roles.remove(role, "VedoGuard: Mesaj tepkisi kaldırıldığı için rol alındı");
      }
    } catch (error) {
      console.error("[VedoGuard] Tepki rolü uygulanamadı:", error);
    }
  }
}
