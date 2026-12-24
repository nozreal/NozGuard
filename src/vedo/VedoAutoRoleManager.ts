import {
  ButtonInteraction,
  Guild,
  GuildMember,
  MessageFlags,
  PermissionsBitField,
  Role,
  StringSelectMenuBuilder,
  StringSelectMenuInteraction,
  StringSelectMenuOptionBuilder
} from "discord.js";
import { IVedoAutoRoleSettings, VedoDatabase } from "./VedoDatabase";
import { VedoContainerBuilder, VEDO_THEME_COLORS } from "./VedoContainerBuilder";
import { VedoThemeCard } from "./VedoThemeCard";

const MAX_AUTO_ROLES = 25;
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
    if (settings && Array.isArray(settings.roleIds)) {
      this.settingsByGuild.set(guildId, {
        roleIds: [...new Set(settings.roleIds)],
        panelTitle: settings.panelTitle,
        panelDescription: settings.panelDescription
      });
    } else {
      this.settingsByGuild.delete(guildId);
    }
  }

  public getSettings(guildId: string): IVedoAutoRoleSettings {
    const existing = this.settingsByGuild.get(guildId);
    if (existing) {
      return existing;
    }
    const empty: IVedoAutoRoleSettings = { roleIds: [] };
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

    return container
      .addTextDisplay(
        `### Tanımlı Otomatik Roller (${validRoleIds.length})\n` +
        `› ${roleMentions}\n` +
        `› *Yeni rol eklemek için \`/otorol ekle\`, paneli kurmak için \`/otorol kur\` kullanınız.*`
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

    container
      .addTextDisplay(
        `› **Seçilebilir Roller (${roles.length}):** ${roleLines}\n` +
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

    let role: Role | null = interaction.guild.roles.cache.get(roleId) || null;
    if (!role && typeof interaction.guild.roles.fetch === "function") {
      role = await interaction.guild.roles.fetch(roleId).catch(() => null);
    }

    if (!role || !this.validateRoleSafety(interaction.guild, role).ok) {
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
        await interaction.editReply(
          this.buildNoticeContainer(
            "Rol Verildi",
            `<@&${role.id}> rolü başarıyla hesabınıza tanımlandı.`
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
}
