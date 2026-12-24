import {
  Client,
  GatewayIntentBits,
  Partials,
  Guild,
  GuildMember,
  PartialGuildMember,
  Events,
  PermissionsBitField,
  REST,
  Routes,
  SlashCommandBuilder,
  ChatInputCommandInteraction,
  ButtonInteraction,
  MessageFlags,
  ChannelType,
  TextChannel,
  Role
} from "discord.js";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { VedoAuditGuard, IVedoRoleGuardLimit } from "./VedoAuditGuard";
import { VedoSpamGuard } from "./VedoSpamGuard";
import { VedoCriticalGuard } from "./VedoCriticalGuard";
import { VedoDatabase } from "./VedoDatabase";
import { VedoVoiceManager } from "./VedoVoiceManager";
import { VedoTicketManager } from "./VedoTicketManager";
import { VedoRoleLimitManager } from "./VedoRoleLimitManager";
import { VedoLockdownManager } from "./VedoLockdownManager";
import { VedoPrivateRoomManager } from "./VedoPrivateRoomManager";
import { VedoAutoRoleManager } from "./VedoAutoRoleManager";
import { VedoContainerBuilder, VEDO_THEME_COLORS } from "./VedoContainerBuilder";
import { VedoTweetCard } from "./VedoTweetCard";
import { VedoThemeCard } from "./VedoThemeCard";
import { VedoEmojiUploader } from "./VedoEmojiUploader";

export interface IVedoGuardConfig {
  guildId: string;
  botName?: string;
  botOwnerId?: string;
  botOfflineMode?: boolean;
  botAvatarHash?: string;
  logChannelId: string;
  joinLeaveChannelId?: string;
  voiceChannelId?: string;
  afkChannelId?: string;
  afkMuteEnabled?: boolean;
  ticketCategoryId?: string;
  staffRoleId?: string;
  registeredRoleId?: string;
  unregisteredRoleId?: string;
  whitelistedUsers: string[];
  whitelistedRoles: string[];
  limits: {
    ban: { limit: number; windowMs: number };
    timeout: { limit: number; windowMs: number };
    channelDelete: { limit: number; windowMs: number };
    roleDelete: { limit: number; windowMs: number };
    spam: {
      messageThreshold: number;
      windowMs: number;
      maxWarnings: number;
      timeoutDurationMs: number;
    };
  };
  roleLimits?: Record<string, IVedoRoleGuardLimit>;
}

export interface IVedoMemberEvent {
  type: "giris" | "cikis";
  userId: string;
  userTag: string;
  timestamp: number;
  accountCreatedSec?: number;
}

export class VedoGuardBot {
  public client: Client;
  public voiceManager: VedoVoiceManager;
  public ticketManager: VedoTicketManager;
  public roleLimitManager: VedoRoleLimitManager;
  public lockdownManager: VedoLockdownManager;
  public privateRoomManager: VedoPrivateRoomManager;
  public autoRoleManager: VedoAutoRoleManager;
  public criticalGuard: VedoCriticalGuard;
  private config: IVedoGuardConfig;
  private auditGuard: VedoAuditGuard;
  private spamGuard: VedoSpamGuard;
  private token: string = "";
  private memberEvents: IVedoMemberEvent[] = [];

  constructor(config: IVedoGuardConfig) {
    this.config = {
      ...config,
      whitelistedUsers: Array.isArray(config.whitelistedUsers) ? [...config.whitelistedUsers] : [],
      whitelistedRoles: Array.isArray(config.whitelistedRoles) ? [...config.whitelistedRoles] : [],
      roleLimits: config.roleLimits ? { ...config.roleLimits } : {}
    };

    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildModeration,
        GatewayIntentBits.GuildWebhooks,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildVoiceStates
      ],
      partials: [
        Partials.Message,
        Partials.Channel,
        Partials.GuildMember,
        Partials.Reaction,
        Partials.User
      ],
      rest: {
        rejectOnRateLimit: (rateLimitData) => {
          const waitMs = Math.max(
            rateLimitData.timeToReset,
            rateLimitData.retryAfter,
            rateLimitData.sublimitTimeout
          );
          return rateLimitData.route.includes("/emojis") && waitMs > 15000;
        }
      }
    });

    this.auditGuard = new VedoAuditGuard(
      this.config.whitelistedUsers,
      this.config.whitelistedRoles,
      this.config.logChannelId,
      this.config.registeredRoleId,
      this.config.roleLimits
    );

    this.spamGuard = new VedoSpamGuard(
      this.config.whitelistedUsers,
      this.config.whitelistedRoles,
      this.config.limits.spam.messageThreshold,
      this.config.limits.spam.windowMs,
      this.config.limits.spam.maxWarnings,
      this.config.limits.spam.timeoutDurationMs
    );

    this.voiceManager = new VedoVoiceManager(this.client);
    this.ticketManager = new VedoTicketManager(this.client, {
      ticketCategoryId: this.config.ticketCategoryId,
      staffRoleId: this.config.staffRoleId,
      registeredRoleId: this.config.registeredRoleId,
      unregisteredRoleId: this.config.unregisteredRoleId
    });

    this.roleLimitManager = new VedoRoleLimitManager(this.client, {
      getDefaultLimits: () => ({
        ban: this.config.limits.ban.limit,
        timeout: this.config.limits.timeout.limit,
        channelDelete: this.config.limits.channelDelete.limit,
        roleDelete: this.config.limits.roleDelete.limit,
        windowSec: Math.max(5, Math.round(this.config.limits.ban.windowMs / 1000))
      }),
      getRoleLimit: (roleId: string) => this.auditGuard.getRoleLimit(roleId),
      saveRoleLimit: async (roleId: string, limit: IVedoRoleGuardLimit) => {
        if (!this.config.roleLimits) {
          this.config.roleLimits = {};
        }
        this.config.roleLimits[roleId] = limit;
        this.auditGuard.setRoleLimit(roleId, limit);
        this.saveConfig();
        return await VedoDatabase.saveRoleLimits(this.config.guildId, this.config.roleLimits);
      },
      getLogChannelId: () => this.config.logChannelId,
      isWhitelisted: (member: GuildMember) => this.isWhitelistedMember(member, member.id),
      isBotOwner: (userId: string) => this.isBotOwner(userId)
    });

    this.criticalGuard = new VedoCriticalGuard({
      isBotOwner: (userId: string) => this.isBotOwner(userId),
      isWhitelistedUser: (userId: string) => this.config.whitelistedUsers.includes(userId),
      revokeWhitelistUser: async (userId: string) => {
        if (!this.config.whitelistedUsers.includes(userId)) {
          return false;
        }
        await this.applyWhitelistChange("cikar", userId, undefined);
        return true;
      },
      getLogChannelId: () => this.config.logChannelId,
      getFallbackRoleId: () => this.config.registeredRoleId
    });

    this.lockdownManager = new VedoLockdownManager({
      getQuerenciaRoleId: () => this.config.registeredRoleId,
      getLogChannelId: () => this.config.logChannelId
    });

    this.privateRoomManager = new VedoPrivateRoomManager(this.client);
    this.autoRoleManager = new VedoAutoRoleManager();

    this.registerEvents();
  }

  private saveConfig(): void {
    try {
      const configPath = path.join(process.cwd(), "config.json");
      fs.writeFileSync(configPath, JSON.stringify(this.config, null, 2), "utf-8");
    } catch (error) {
      console.error("[VedoGuard] Config kaydedilemedi:", error);
    }
  }

  private async syncBotAvatar(): Promise<void> {
    const avatarPath = path.join(process.cwd(), "assets", "bot-avatar.jpg");
    if (!fs.existsSync(avatarPath)) {
      return;
    }
    try {
      const avatarBuffer = fs.readFileSync(avatarPath);
      const currentHash = crypto.createHash("sha256").update(avatarBuffer).digest("hex");
      if (this.config.botAvatarHash === currentHash) {
        return;
      }
      await this.client.user?.setAvatar(avatarBuffer);
      this.config.botAvatarHash = currentHash;
      this.saveConfig();
      console.log("[VedoGuard] Bot profil fotoğrafı başarıyla güncellendi.");
    } catch (error) {
      console.error("[VedoGuard] Bot profil fotoğrafı güncellenemedi:", error);
    }
  }

  private async syncBotName(): Promise<void> {
    const targetName = this.config.botName?.trim();
    if (!targetName) {
      return;
    }

    if (this.client.user && this.client.user.username !== targetName) {
      try {
        await this.client.user.setUsername(targetName);
        console.log(`[VedoGuard] Bot kullanıcı adı "${targetName}" olarak güncellendi.`);
      } catch (error) {
        console.error("[VedoGuard] Bot kullanıcı adı güncellenemedi:", error);
      }
    }

    const guild = this.client.guilds.cache.get(this.config.guildId);
    if (guild?.members.me && guild.members.me.nickname !== targetName) {
      try {
        await guild.members.me.setNickname(targetName);
        console.log(`[VedoGuard] Bot sunucu takma adı "${targetName}" olarak güncellendi.`);
      } catch (error) {
        console.error("[VedoGuard] Bot sunucu takma adı güncellenemedi:", error);
      }
    }
  }

  private buildSlashCommands(): { toJSON(): any }[] {
    const commands = [
      new SlashCommandBuilder()
        .setName("kayit")
        .setDescription("Kayıt ve mülakat sistemini yönetir")
        .addSubcommand((sub) =>
          sub
            .setName("ayarla")
            .setDescription("Kayıt ve mülakat rollerini ve kategorisini ayarlar")
            .addRoleOption((opt) =>
              opt.setName("uye-rolu").setDescription("Onaylanan üyeye verilecek kayıtlı rol (@querencia)").setRequired(true)
            )
            .addRoleOption((opt) =>
              opt.setName("mulakat-rolu").setDescription("Mülakata giren üyeye verilecek rol (@Mülakat)").setRequired(true)
            )
            .addRoleOption((opt) =>
              opt.setName("yetkili-rolu").setDescription("Mülakatları inceleyip onaylayacak yetkili rolü").setRequired(false)
            )
            .addChannelOption((opt) =>
              opt
                .setName("kategori")
                .setDescription("Mülakat kanallarının açılacağı kategori")
                .addChannelTypes(ChannelType.GuildCategory)
                .setRequired(false)
            )
        )
        .addSubcommand((sub) =>
          sub
            .setName("kur")
            .setDescription("Mülakat başvuru butonlu paneli belirtilen kanala kurar")
            .addChannelOption((opt) =>
              opt
                .setName("kanal")
                .setDescription("Panelin kurulacağı metin kanalı")
                .addChannelTypes(ChannelType.GuildText)
                .setRequired(true)
            )
        )
        .addSubcommand((sub) =>
          sub.setName("bilgi").setDescription("Mevcut kayıt ve mülakat yapılandırmasını görüntüler")
        ),

      new SlashCommandBuilder()
        .setName("mulakat")
        .setDescription("Mülakat onayında verilecek ve alınacak rolleri yönetir")
        .addSubcommand((sub) =>
          sub
            .setName("verilecek-rol")
            .setDescription("Mülakat kabul edildiğinde adaya verilecek rolü belirler")
            .addRoleOption((opt) =>
              opt.setName("rol").setDescription("Onay sonrası verilecek rol").setRequired(true)
            )
        )
        .addSubcommand((sub) =>
          sub
            .setName("alinacak-rol")
            .setDescription("Mülakat kabul edildiğinde adaydan alınacak rolü belirler")
            .addRoleOption((opt) =>
              opt.setName("rol").setDescription("Onay sonrası alınacak mülakat rolü").setRequired(true)
            )
        ),

      new SlashCommandBuilder()
        .setName("ticket")
        .setDescription("Ticket ve mülakat odası yönetim komutları")
        .addSubcommand((sub) =>
          sub
            .setName("ayarla")
            .setDescription("Ticket açılacak kategoriyi ve yetkilisini belirler")
            .addChannelOption((opt) =>
              opt
                .setName("kategori")
                .setDescription("Ticket/mülakat kanallarının açılacağı kategori")
                .addChannelTypes(ChannelType.GuildCategory)
                .setRequired(true)
            )
            .addRoleOption((opt) =>
              opt.setName("yetkili-rolu").setDescription("Ticket odalarını yönetecek ekip rolü").setRequired(false)
            )
            .addChannelOption((opt) =>
              opt
                .setName("log-kanali")
                .setDescription("Kapanan biletlerin loglanacağı metin kanalı")
                .addChannelTypes(ChannelType.GuildText)
                .setRequired(false)
            )
        )
        .addSubcommand((sub) =>
          sub
            .setName("kur")
            .setDescription("Mülakat/ticket başvuru panelini kanala gönderir")
            .addChannelOption((opt) =>
              opt
                .setName("kanal")
                .setDescription("Panelin gönderileceği metin kanalı")
                .addChannelTypes(ChannelType.GuildText)
                .setRequired(true)
            )
        )
        .addSubcommand((sub) =>
          sub.setName("kapat").setDescription("Bulunulan mülakat odasını güvenle siler")
        ),

      new SlashCommandBuilder()
        .setName("guard")
        .setDescription("Sunucu koruma, log, ses ve limit yönetim komutları")
        .addSubcommand((sub) =>
          sub
            .setName("ayarla")
            .setDescription("Guard log kanalını, ses odasını ve limitleri yapılandırır")
            .addChannelOption((opt) =>
              opt
                .setName("log-kanali")
                .setDescription("Güvenlik ihlallerinin bildirileceği metin kanalı")
                .addChannelTypes(ChannelType.GuildText)
                .setRequired(false)
            )
            .addChannelOption((opt) =>
              opt
                .setName("ses-kanali")
                .setDescription("Botun 7/24 kalacağı ses kanalı")
                .addChannelTypes(ChannelType.GuildVoice)
                .setRequired(false)
            )
            .addIntegerOption((opt) =>
              opt.setName("ban-limit").setDescription("10 dakikada uygulanabilecek maksimum ban sayısı").setRequired(false)
            )
            .addIntegerOption((opt) =>
              opt.setName("timeout-limit").setDescription("10 dakikada uygulanabilecek maksimum timeout sayısı").setRequired(false)
            )
        )
        .addSubcommand((sub) =>
          sub.setName("limitler").setDescription("Aktif sunucu guard limitlerini listeler")
        )
        .addSubcommand((sub) =>
          sub
            .setName("whitelist")
            .setDescription("Guard cezalarından muaf tutulacak kullanıcı veya rolü yönetir")
            .addStringOption((opt) =>
              opt
                .setName("islem")
                .setDescription("Yapılacak işlem")
                .setRequired(true)
                .addChoices({ name: "Ekle", value: "ekle" }, { name: "Çıkar", value: "cikar" })
            )
            .addUserOption((opt) => opt.setName("kullanici").setDescription("Muaf tutulacak kullanıcı").setRequired(false))
            .addRoleOption((opt) => opt.setName("rol").setDescription("Muaf tutulacak rol").setRequired(false))
        ),

      new SlashCommandBuilder()
        .setName("whitelist")
        .setDescription("Bot komutlarına erişebilecek güvenilir kullanıcı/rol listesini yönetir (Yalnızca Sahip)")
        .addSubcommand((sub) =>
          sub
            .setName("ekle")
            .setDescription("Seçilen kullanıcıyı veya rolü whitelist'e ekler")
            .addUserOption((opt) =>
              opt.setName("kullanici").setDescription("Whitelist'e eklenecek kullanıcı").setRequired(false)
            )
            .addRoleOption((opt) =>
              opt.setName("rol").setDescription("Whitelist'e eklenecek rol").setRequired(false)
            )
        )
        .addSubcommand((sub) =>
          sub
            .setName("cikar")
            .setDescription("Seçilen kullanıcıyı veya rolü whitelist'ten çıkarır")
            .addUserOption((opt) =>
              opt.setName("kullanici").setDescription("Whitelist'ten çıkarılacak kullanıcı").setRequired(false)
            )
            .addRoleOption((opt) =>
              opt.setName("rol").setDescription("Whitelist'ten çıkarılacak rol").setRequired(false)
            )
        )
        .addSubcommand((sub) =>
          sub.setName("liste").setDescription("Aktif whitelist kullanıcılarını, rollerini ve kritik koruma kurallarını listeler")
        ),

      new SlashCommandBuilder()
        .setName("rolver")
        .setDescription("Kullanıcıya rol verir ve role özel guard limitlerini belirler")
        .addRoleOption((opt) =>
          opt.setName("rol").setDescription("Kullanıcıya verilecek rol").setRequired(true)
        )
        .addUserOption((opt) =>
          opt.setName("kullanici").setDescription("Rolün verileceği kullanıcı").setRequired(true)
        ),

      new SlashCommandBuilder()
        .setName("tweet")
        .setDescription("X (Twitter) formatında görsel veya mesaj paylaşır")
        .addStringOption((opt) =>
          opt.setName("mesaj").setDescription("Paylaşılacak tweet içeriği").setRequired(true).setMaxLength(500)
        )
        .addAttachmentOption((opt) =>
          opt.setName("gorsel").setDescription("Tweet'e eklenecek fotoğraf").setRequired(false)
        ),

      new SlashCommandBuilder()
        .setName("emojiyukle")
        .setDescription("Seçilen .zip arşivindeki veya görseldeki tüm emojileri querencia adıyla yükler")
        .addAttachmentOption((opt) =>
          opt
            .setName("dosya")
            .setDescription("İçinde emojiler bulunan .zip dosyası veya tek görsel (PNG/JPG/WEBP/GIF)")
            .setRequired(true)
        ),

      new SlashCommandBuilder()
        .setName("giris-cikis")
        .setDescription("Sunucuya girenleri ve çıkanları görüntüler veya log kanalını ayarlar")
        .addSubcommand((sub) =>
          sub
            .setName("liste")
            .setDescription("Sunucuya son giren ve çıkan üyelerin listesini görüntüler")
        )
        .addSubcommand((sub) =>
          sub
            .setName("ayarla")
            .setDescription("Giriş ve çıkış bildirimlerinin otomatik yapılacağı metin kanalını ayarlar")
            .addChannelOption((opt) =>
              opt
                .setName("kanal")
                .setDescription("Bildirimlerin yapılacağı metin kanalı")
                .addChannelTypes(ChannelType.GuildText)
                .setRequired(true)
            )
        )
        .addSubcommand((sub) =>
          sub
            .setName("kapat")
            .setDescription("Otomatik giriş ve çıkış bildirimlerini kapatır")
        ),

      new SlashCommandBuilder()
        .setName("ses")
        .setDescription("Ses sistemleri ve AFK yönetimi")
        .addSubcommand((sub) =>
          sub
            .setName("afk")
            .setDescription("AFK odasına giren üyelerin otomatik susturulmasını (mute) ayarlar")
            .addChannelOption((opt) =>
              opt
                .setName("kanal")
                .setDescription("AFK ses kanalı (boş bırakılırsa sunucunun varsayılan AFK odası kullanılır)")
                .addChannelTypes(ChannelType.GuildVoice)
                .setRequired(false)
            )
            .addBooleanOption((opt) =>
              opt
                .setName("durum")
                .setDescription("AFK otomatik susturma aktif olsun mu? (Açık: true / Kapalı: false)")
                .setRequired(false)
            )
        ),

      new SlashCommandBuilder()
        .setName("bot")
        .setDescription("Bot çevrimdışı (uyku) ve çevrimiçi kontrol komutları (Yalnızca Bot Sahibi)")
        .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator)
        .addSubcommand((sub) =>
          sub
            .setName("durum")
            .setDescription("Botu çevrimdışı/çevrimiçi yapar veya anlık çalışma durumunu gösterir")
            .addStringOption((opt) =>
              opt
                .setName("islem")
                .setDescription("Uygulanacak durum işlemi")
                .setRequired(true)
                .addChoices(
                  { name: "Çevrimdışı Yap (Görünmez + Uyku Modu)", value: "kapat" },
                  { name: "Çevrimiçi Yap (Aktif)", value: "ac" },
                  { name: "Durum Göster", value: "bilgi" }
                )
            )
        )
        .addSubcommand((sub) =>
          sub
            .setName("panel")
            .setDescription("Butonlu çevrimdışı/çevrimiçi bot kontrol panelini kanala kurar")
        ),

      new SlashCommandBuilder()
        .setName("sil")
        .setDescription("Belirtilen miktarda mesajı kanaldan toplu olarak siler")
        .addIntegerOption((option) =>
          option
            .setName("sayi")
            .setDescription("Silinecek mesaj sayısı (1-100)")
            .setRequired(true)
            .setMinValue(1)
            .setMaxValue(100)
        ),

      new SlashCommandBuilder()
        .setName("ping")
        .setDescription("Botun anlık gecikme süresini görüntüler"),

      new SlashCommandBuilder()
        .setName("yardim")
        .setDescription("VedoGuard bot komut rehberini listeler"),

      new SlashCommandBuilder()
        .setName("kayit-paneli")
        .setDescription("Mülakat ve kayıt başvuru panelini kanala kurar"),

      new SlashCommandBuilder()
        .setName("ses-paneli")
        .setDescription("7/24 ses kontrol panelini kanala gönderir"),

      new SlashCommandBuilder()
        .setName("kapat")
        .setDescription("Sunucudaki tüm odaları gizler ve tüm üyelerin rollerini alır (Yalnızca Sahip)")
        .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator),

      new SlashCommandBuilder()
        .setName("aç")
        .setDescription("Gizlenen odaları açar ve herkese querencia rolü verir (Yalnızca Sahip)")
        .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator),

      new SlashCommandBuilder()
        .setName("oda")
        .setDescription("Kişisel özel ses odası sistemini ve panelini yönetir")
        .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator)
        .addSubcommand((sub) =>
          sub
            .setName("ayarla")
            .setDescription("Oda Oluştur ses kanalını, kategoriyi ve varsayılan limiti ayarlar")
            .addChannelOption((opt) =>
              opt
                .setName("kanal")
                .setDescription("Üyelerin girince oda açacağı ses kanalı (boşsa otomatik oluşturulabilir)")
                .addChannelTypes(ChannelType.GuildVoice)
                .setRequired(false)
            )
            .addChannelOption((opt) =>
              opt
                .setName("kategori")
                .setDescription("Özel odaların açılacağı kategori")
                .addChannelTypes(ChannelType.GuildCategory)
                .setRequired(false)
            )
            .addIntegerOption((opt) =>
              opt
                .setName("varsayilan-limit")
                .setDescription("Açılan odalar için varsayılan kişi limiti (0 = Sınırsız)")
                .setMinValue(0)
                .setMaxValue(99)
                .setRequired(false)
            )
        )
        .addSubcommand((sub) =>
          sub
            .setName("kur")
            .setDescription("Özel ses odası yönetim panelini belirtilen kanala gönderir")
            .addChannelOption((opt) =>
              opt
                .setName("kanal")
                .setDescription("Panelin gönderileceği metin kanalı")
                .addChannelTypes(ChannelType.GuildText)
                .setRequired(false)
            )
        ),

      new SlashCommandBuilder()
        .setName("otorol")
        .setDescription("Butonlu / menülü otomatik rol alma panelini ve rollerini yönetir")
        .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator)
        .addSubcommand((sub) =>
          sub
            .setName("ekle")
            .setDescription("Otomatik rol alma paneline yeni bir rol ekler")
            .addRoleOption((opt) =>
              opt.setName("rol").setDescription("Üyelere sunulacak rol").setRequired(true)
            )
        )
        .addSubcommand((sub) =>
          sub
            .setName("cikar")
            .setDescription("Belirtilen rolü otomatik rol panelinden çıkarır")
            .addRoleOption((opt) =>
              opt.setName("rol").setDescription("Listeden çıkarılacak rol").setRequired(true)
            )
        )
        .addSubcommand((sub) =>
          sub
            .setName("alinacak-rol")
            .setDescription("Üye butona veya tepkiye tıklayıp rol aldığında üzerinden kaldırılacak rolü belirler")
            .addRoleOption((opt) =>
              opt
                .setName("rol")
                .setDescription("Rol verilirken üyeden alınacak rol (örn. @Unregistered)")
                .setRequired(true)
            )
        )
        .addSubcommand((sub) =>
          sub.setName("liste").setDescription("Otomatik rol panelindeki kayıtlı rolleri görüntüler")
        )
        .addSubcommand((sub) =>
          sub
            .setName("kur")
            .setDescription("Otomatik rol alma panelini belirtilen kanala gönderir")
            .addChannelOption((opt) =>
              opt
                .setName("kanal")
                .setDescription("Panelin gönderileceği metin kanalı")
                .addChannelTypes(ChannelType.GuildText)
                .setRequired(false)
            )
            .addStringOption((opt) =>
              opt
                .setName("baslik")
                .setDescription("Panel başlığı (opsiyonel)")
                .setMaxLength(64)
                .setRequired(false)
            )
            .addStringOption((opt) =>
              opt
                .setName("aciklama")
                .setDescription("Panel açıklaması (opsiyonel)")
                .setMaxLength(200)
                .setRequired(false)
            )
        )
        .addSubcommand((sub) =>
          sub
            .setName("tepki-ekle")
            .setDescription("Bir mesaja atılan emoji tepkisine otomatik rol bağlar")
            .addStringOption((opt) =>
              opt
                .setName("mesaj")
                .setDescription("Mesaj bağlantısı (Mesaj Bağlantısını Kopyala) veya mesaj ID'si")
                .setRequired(true)
            )
            .addStringOption((opt) =>
              opt
                .setName("emoji")
                .setDescription("Tıklanacak emoji (ör. 🔥 veya sunucu özel emojisi)")
                .setRequired(true)
            )
            .addRoleOption((opt) =>
              opt
                .setName("rol")
                .setDescription("Tepkiye tıklayan üyeye verilecek rol")
                .setRequired(true)
            )
        )
        .addSubcommand((sub) =>
          sub
            .setName("tepki-cikar")
            .setDescription("Mesajdaki emoji tepki-rol eşleşmesini kaldırır")
            .addStringOption((opt) =>
              opt
                .setName("mesaj")
                .setDescription("Mesaj bağlantısı veya mesaj ID'si")
                .setRequired(true)
            )
            .addStringOption((opt) =>
              opt
                .setName("emoji")
                .setDescription("Kaldırılacak tepki emojisi")
                .setRequired(true)
            )
        )
        .addSubcommand((sub) =>
          sub
            .setName("tepki-liste")
            .setDescription("Mesaj tepkilerine bağlı otomatik rol eşleşmelerini listeler")
        )
    ];

    return commands;
  }

  public getSlashCommandDefinitions(): any[] {
    return this.buildSlashCommands().map((c) => c.toJSON());
  }

  private async registerSlashCommands(): Promise<void> {
    try {
      const rest = new REST().setToken(this.token);
      await rest.put(
        Routes.applicationGuildCommands(this.client.user!.id, this.config.guildId),
        { body: this.getSlashCommandDefinitions() }
      );
      console.log("[VedoGuard] Slash komutları (/) başarıyla sunucuya kaydedildi.");
    } catch (error) {
      console.error("[VedoGuard] Slash komutları kaydedilirken hata oluştu:", error);
    }
  }

  public async getLimitsContainer(guild?: Guild | null): Promise<VedoContainerBuilder> {
    const cardBuffer = await VedoThemeCard.generate({
      title: "SUNUCU KORUMA LİMİTLERİ",
      greeting: "Querencia Güvenlik Eşiği,",
      subtitle: "Yetkili kötüye kullanımını ve sohbet saldırılarını engelleyen aktif koruma sınırları.",
      accentColor: "#D4AF37",
      watermark: "QUERENCIA",
      iconUrl: guild?.iconURL({ extension: "png", size: 128 }) || undefined,
      columns: 3,
      items: [
        {
          icon: "bolt",
          title: "Ban Limiti",
          description: `${this.config.limits.ban.limit} Ban / ${this.config.limits.ban.windowMs / 1000} Saniye`
        },
        {
          icon: "clock",
          title: "Timeout Limiti",
          description: `${this.config.limits.timeout.limit} Timeout / ${this.config.limits.timeout.windowMs / 1000} Saniye`
        },
        {
          icon: "trash",
          title: "Kanal Silme",
          description: `${this.config.limits.channelDelete.limit} Kanal / ${this.config.limits.channelDelete.windowMs / 1000} Saniye`
        },
        {
          icon: "lock",
          title: "Rol Silme",
          description: `${this.config.limits.roleDelete.limit} Rol / ${this.config.limits.roleDelete.windowMs / 1000} Saniye`
        },
        {
          icon: "chat",
          title: "Spam Eşiği",
          description: `${this.config.limits.spam.messageThreshold} Mesaj / ${this.config.limits.spam.windowMs / 1000}sn — ${this.config.limits.spam.maxWarnings} Uyarı`
        },
        {
          icon: "shield",
          title: "Yaptırım Politikası",
          description: "Roller alınır, @Querencia rolü verilir",
          accent: "#EF4444"
        }
      ]
    });

    const roleLimitEntries = Object.entries(this.auditGuard.getAllRoleLimits());
    const roleLimitLines = roleLimitEntries
      .slice(0, 10)
      .map(
        ([roleId, rule]) =>
          `› <@&${roleId}> — Ban: \`${rule.ban.limit}\` • Timeout: \`${rule.timeout.limit}\` • Kanal Silme: \`${rule.channelDelete.limit}\` • Rol Silme: \`${rule.roleDelete.limit}\` (\`${Math.round(rule.ban.windowMs / 1000)}sn\`)`
      );
    if (roleLimitEntries.length > 10) {
      roleLimitLines.push(`› *...ve ${roleLimitEntries.length - 10} rol daha.*`);
    }
    const roleLimitsSection =
      roleLimitLines.length > 0
        ? `\n\n**Role Özel Guard Limitleri (${roleLimitEntries.length} Rol)**\n${roleLimitLines.join("\n")}`
        : "";

    return new VedoContainerBuilder()
      .setAccentColor(VEDO_THEME_COLORS.gold)
      .setImageBuffer(cardBuffer, "vedo-limitler.png")
      .addTextDisplay(
        `› *İhlal durumunda yetkili rolleri otomatik olarak alınır, üye rolü (${this.config.registeredRoleId ? `<@&${this.config.registeredRoleId}>` : "@Querencia"}) verilir ve denetim kaydına işlenir.*${roleLimitsSection}`
      )
      .addSeparator(true, 1)
      .setFooter("Made by Noz");
  }

  public async getHelpContainer(guild?: Guild | null): Promise<VedoContainerBuilder> {
    const cardBuffer = await VedoThemeCard.generate({
      title: "KOMUT REHBERİ",
      greeting: "Merhaba Querencia yetkilileri,",
      subtitle: "Sunucu genelinde yetkili yönetim, güvenlik, mülakat ve topluluk komutları rehberi.",
      accentColor: "#D4AF37",
      watermark: "QUERENCIA",
      iconUrl: guild?.iconURL({ extension: "png", size: 128 }) || undefined,
      columns: 3,
      items: [
        {
          icon: "user",
          title: "Kayıt & Mülakat",
          description: "/mulakat verilecek-rol, alinacak-rol, /kayit"
        },
        {
          icon: "file",
          title: "Ticket Odaları",
          description: "/ticket ayarla, kur, kapat komutları"
        },
        {
          icon: "shield",
          title: "Guard & Güvenlik",
          description: "/guard ayarla, limitler, /whitelist, /rolver"
        },
        {
          icon: "mic",
          title: "Ses & Özel Oda",
          description: "/ses afk, /ses-paneli, /oda ayarla|kur"
        },
        {
          icon: "power",
          title: "Bot & Sunucu Kontrolü",
          description: "/bot durum, /bot panel, /kapat, /aç (Sahip)"
        },
        {
          icon: "chat",
          title: "Roller & Topluluk",
          description: "/otorol ekle|kur, /emojiyukle, /giris-cikis, /tweet"
        }
      ]
    });

    return new VedoContainerBuilder()
      .setAccentColor(VEDO_THEME_COLORS.gold)
      .setImageBuffer(cardBuffer, "vedo-yardim.png")
      .addTextDisplay(
        `› **Mülakat & Kayıt:** \`/mulakat verilecek-rol\`, \`/mulakat alinacak-rol\`, \`/kayit kur\`, \`/kayit bilgi\`\n` +
        `› **Ticket & Özel Oda:** \`/ticket ayarla\`, \`/ticket kur\`, \`/oda ayarla\`, \`/oda kur\`\n` +
        `› **Otomatik Rol & Topluluk:** \`/otorol ekle|cikar|alinacak-rol|liste|kur|tepki-ekle|tepki-cikar|tepki-liste\`, \`/emojiyukle\`, \`/giris-cikis\`, \`/tweet\`, \`/sil\`\n` +
        `› **Guard & Kontrol:** \`/guard ayarla\`, \`/guard limitler\`, \`/whitelist\`, \`/rolver\`, \`/bot durum\`, \`/kapat\`, \`/aç\``
      )
      .addSeparator(true, 1)
      .setFooter("Made by Noz");
  }

  public isBotOwner(userId: string): boolean {
    if (!this.config.botOwnerId) {
      return false;
    }
    const ownerIds = this.config.botOwnerId
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id.length > 0);
    return ownerIds.includes(userId);
  }

  public isServerOrBotOwner(userId: string, guild?: Guild | null): boolean {
    if (this.isBotOwner(userId)) {
      return true;
    }
    if (guild && guild.ownerId === userId) {
      return true;
    }
    return false;
  }

  public isWhitelistedMember(member?: GuildMember | null, userId?: string): boolean {
    const targetId = userId || member?.id;
    if (targetId && this.config.whitelistedUsers.includes(targetId)) {
      return true;
    }
    if (
      member?.roles?.cache &&
      member.roles.cache.some((role) => this.config.whitelistedRoles.includes(role.id))
    ) {
      return true;
    }
    return false;
  }

  public async hasCommandAccess(
    interaction: ChatInputCommandInteraction,
    requiredPermission?: bigint
  ): Promise<boolean> {
    if (!interaction.guild) {
      return false;
    }
    if (this.isServerOrBotOwner(interaction.user.id, interaction.guild)) {
      return true;
    }

    let member = (interaction.member as GuildMember | null) || null;
    if ((!member || !member.roles?.cache) && interaction.guild.members) {
      if (typeof interaction.guild.members.fetch === "function") {
        member = await interaction.guild.members.fetch(interaction.user.id).catch(() => member);
      }
      if (!member && interaction.guild.members.cache) {
        member = interaction.guild.members.cache.get(interaction.user.id) || null;
      }
    }

    if (this.isWhitelistedMember(member, interaction.user.id)) {
      return true;
    }

    if (requiredPermission) {
      if (
        member?.permissions &&
        typeof member.permissions.has === "function" &&
        member.permissions.has(requiredPermission)
      ) {
        return true;
      }
      if (
        interaction.memberPermissions &&
        typeof interaction.memberPermissions.has === "function" &&
        interaction.memberPermissions.has(requiredPermission)
      ) {
        return true;
      }
    }

    return false;
  }

  private getUnauthorizedContainer(customMessage?: string): VedoContainerBuilder {
    return new VedoContainerBuilder()
      .setAccentColor(VEDO_THEME_COLORS.danger)
      .addTextDisplay(
        `### Yetkisiz İşlem\n` +
        `› *${customMessage || "Bu komutu kullanabilmek için Yönetici veya Whitelist yetkisine sahip olmalısınız."}*`
      )
      .addSeparator(true, 1)
      .setFooter("Made by Noz");
  }

  public async applyWhitelistChange(
    action: "ekle" | "cikar",
    userId?: string,
    roleId?: string
  ): Promise<boolean> {
    if (!Array.isArray(this.config.whitelistedUsers)) {
      this.config.whitelistedUsers = [];
    }
    if (!Array.isArray(this.config.whitelistedRoles)) {
      this.config.whitelistedRoles = [];
    }

    if (action === "ekle") {
      if (userId) {
        if (!this.config.whitelistedUsers.includes(userId)) {
          this.config.whitelistedUsers.push(userId);
        }
        this.auditGuard.addWhitelistedUser(userId);
        this.spamGuard.addWhitelistedUser(userId);
      }
      if (roleId) {
        if (!this.config.whitelistedRoles.includes(roleId)) {
          this.config.whitelistedRoles.push(roleId);
        }
        this.auditGuard.addWhitelistedRole(roleId);
        this.spamGuard.addWhitelistedRole(roleId);
      }
    } else {
      if (userId) {
        this.config.whitelistedUsers = this.config.whitelistedUsers.filter((id) => id !== userId);
        this.auditGuard.removeWhitelistedUser(userId);
        this.spamGuard.removeWhitelistedUser(userId);
      }
      if (roleId) {
        this.config.whitelistedRoles = this.config.whitelistedRoles.filter((id) => id !== roleId);
        this.auditGuard.removeWhitelistedRole(roleId);
        this.spamGuard.removeWhitelistedRole(roleId);
      }
    }

    this.saveConfig();
    return await VedoDatabase.saveWhitelist(
      this.config.guildId,
      this.config.whitelistedUsers,
      this.config.whitelistedRoles
    );
  }

  public async getWhitelistContainer(guild?: Guild | null): Promise<VedoContainerBuilder> {
    const users = this.config.whitelistedUsers || [];
    const roles = this.config.whitelistedRoles || [];

    const usersText =
      users.length > 0 ? users.slice(0, 15).map((id) => `<@${id}>`).join(", ") : "`Henüz eklenmedi`";
    const rolesText =
      roles.length > 0 ? roles.slice(0, 15).map((id) => `<@&${id}>`).join(", ") : "`Henüz eklenmedi`";

    let cardBuffer: Buffer | null = null;
    try {
      cardBuffer = await VedoThemeCard.generate({
        title: "WHITELIST YÖNETİMİ",
        greeting: "Querencia Güvenlik Politikası,",
        subtitle: "Whitelist üyeleri bot komutlarını kullanabilir; URL, sunucu ayarları, bot ve webhook korumasına takılır.",
        accentColor: "#D4AF37",
        watermark: "QUERENCIA",
        iconUrl: guild?.iconURL({ extension: "png", size: 128 }) || undefined,
        columns: 2,
        items: [
          {
            icon: "user",
            title: "Whitelist Kullanıcılar",
            description: `${users.length} kayıtlı kullanıcı`
          },
          {
            icon: "crown",
            title: "Whitelist Roller",
            description: `${roles.length} kayıtlı rol`
          },
          {
            icon: "check",
            title: "İzinli Komutlar",
            description: "Tüm bot komutları (/whitelist ve /bot hariç)",
            accent: "#22C55E"
          },
          {
            icon: "lock",
            title: "Kritik Kısıtlama",
            description: "URL, Ad/İkon/Banner, Bot ve Webhook yasaklı",
            accent: "#EF4444"
          }
        ]
      });
    } catch {}

    const container = new VedoContainerBuilder().setAccentColor(VEDO_THEME_COLORS.gold);
    if (cardBuffer) {
      container.setImageBuffer(cardBuffer, "vedo-whitelist.png");
    }

    return container
      .addTextDisplay(
        `### Aktif Whitelist Listesi\n` +
        `› **Kullanıcılar (${users.length}):** ${usersText}\n` +
        `› **Roller (${roles.length}):** ${rolesText}\n` +
        `› **Kritik Koruma:** *Whitelist üyeleri Özel URL, Sunucu Adı/İkonu/Banner'ı, Bot Ekleme ve Webhook Oluşturma işlemlerine müdahale ederse değişiklik geri alınır, whitelist ve yetkili rolleri sıfırlanır.*`
      )
      .addSeparator(true, 1)
      .setFooter("Made by Noz");
  }

  public async getBotControlContainer(guild?: Guild | null): Promise<VedoContainerBuilder> {
    const isOffline = Boolean(this.config.botOfflineMode);
    const ownerDisplay = this.config.botOwnerId
      ? `<@${this.config.botOwnerId.split(",")[0].trim()}>`
      : "`Tanımlanmadı`";
    const ownerIdRaw = this.config.botOwnerId
      ? this.config.botOwnerId.split(",")[0].trim()
      : "Tanımlanmadı";
    const voiceStatusText = isOffline
      ? "Uyku Modunda Kapalı"
      : this.voiceManager.isConnected()
        ? "Bağlı (7/24 Aktif)"
        : "Hazır";

    const cardBuffer = await VedoThemeCard.generate({
      title: "BOT KONTROL PANELİ",
      greeting: "Querencia Sistem Yönetimi,",
      subtitle: "Botun Discord görünürlüğünü, 7/24 ses bağlantısını ve uyku modunu anlık olarak yönetin.",
      accentColor: isOffline ? "#EF4444" : "#D4AF37",
      watermark: "QUERENCIA",
      iconUrl: guild?.iconURL({ extension: "png", size: 128 }) || undefined,
      columns: 2,
      items: [
        {
          icon: "power",
          title: "Çalışma Durumu",
          description: isOffline ? "Çevrimdışı (Görünmez + Uyku Modu)" : "Çevrimiçi (Aktif & Koruma Açık)",
          accent: isOffline ? "#EF4444" : "#22C55E"
        },
        {
          icon: "shield",
          title: "Guard & Otomasyon",
          description: isOffline ? "Duraklatıldı" : "Aktif",
          accent: isOffline ? "#F59E0B" : "#22C55E"
        },
        {
          icon: "mic",
          title: "7/24 Ses Bağlantısı",
          description: voiceStatusText
        },
        {
          icon: "crown",
          title: "Yetkili Sahip",
          description: ownerIdRaw
        }
      ]
    });

    return new VedoContainerBuilder()
      .setAccentColor(isOffline ? VEDO_THEME_COLORS.danger : VEDO_THEME_COLORS.gold)
      .setImageBuffer(cardBuffer, "vedo-bot-panel.png")
      .addTextDisplay(
        `› **Durum:** ${isOffline ? "● Çevrimdışı (Uyku Modu)" : "● Çevrimiçi (Aktif)"}  •  **Yetkili Sahip:** ${ownerDisplay}`
      )
      .addSeparator(true, 1)
      .addActionRow([
        {
          type: 2,
          style: 4,
          label: "Çevrimdışı Yap",
          custom_id: "vedo_bot_offline_btn",
          disabled: isOffline
        },
        {
          type: 2,
          style: 3,
          label: "Çevrimiçi Yap",
          custom_id: "vedo_bot_online_btn",
          disabled: !isOffline
        },
        {
          type: 2,
          style: 2,
          label: "Durumu Yenile",
          custom_id: "vedo_bot_status_btn"
        }
      ])
      .setFooter("Made by Noz");
  }

  private getOwnerOnlyContainer(): VedoContainerBuilder {
    return new VedoContainerBuilder()
      .setAccentColor(VEDO_THEME_COLORS.danger)
      .addTextDisplay(
        `### Yetkisiz İşlem\n` +
        `› *Bu komut ve kontrol paneli yalnızca bot sahibi tarafından kullanılabilir.*`
      )
      .addSeparator(true, 1)
      .setFooter("Made by Noz");
  }

  private getOfflineNoticeContainer(): VedoContainerBuilder {
    return new VedoContainerBuilder()
      .setAccentColor(VEDO_THEME_COLORS.danger)
      .addTextDisplay(
        `### Bot Çevrimdışı (Uyku Modunda)\n` +
        `› *Bot şu anda sahibi tarafından çevrimdışı/bakım moduna alınmıştır. Aktif edildiğinde komutlar yeniden çalışacaktır.*`
      )
      .addSeparator(true, 1)
      .setFooter("Made by Noz");
  }

  public async setOfflineMode(offline: boolean, actorUserId?: string): Promise<void> {
    this.config.botOfflineMode = offline;
    this.saveConfig();

    this.client.user?.setPresence({
      status: offline ? "invisible" : "online",
      activities: []
    });

    if (offline) {
      this.voiceManager.disconnect();
    } else if (this.config.voiceChannelId) {
      await this.voiceManager.join(this.config.guildId, this.config.voiceChannelId);
    }

    if (this.config.logChannelId) {
      const guild = this.client.guilds.cache.get(this.config.guildId);
      const logChannel = guild?.channels.cache.get(this.config.logChannelId);
      if (logChannel && "send" in logChannel) {
        const logContainer = new VedoContainerBuilder()
          .setAccentColor(offline ? VEDO_THEME_COLORS.danger : VEDO_THEME_COLORS.success)
          .addTextDisplay(
            `### ${offline ? "Bot Çevrimdışı (Uyku Modu)" : "Bot Çevrimiçi Moda Geçti"}\n` +
            `› **Yeni Durum:** ${offline ? "`Çevrimdışı (Görünmez + Uyku)`" : "`Çevrimiçi (Aktif)`"}\n` +
            `› **İşlemi Yapan:** ${actorUserId ? `<@${actorUserId}>` : "`Sistem`"}\n` +
            `› **Zaman:** <t:${Math.floor(Date.now() / 1000)}:R>\n` +
            `› *${offline ? "Bot görünmez duruma alındı, ses kanalından çıkarıldı ve tüm guard/komut otomasyonları duraklatıldı." : "Bot tekrar çevrimiçi duruma geçti ve tüm guard/ses sistemleri aktifleştirildi."}*`
          )
          .addSeparator(true, 1)
          .setFooter("Made by Noz");

        await (logChannel as TextChannel).send(logContainer.toReply()).catch(() => {});
      }
    }
  }

  private async handleBotPanelButton(interaction: ButtonInteraction): Promise<void> {
    if (!this.isBotOwner(interaction.user.id)) {
      await interaction.reply(this.getOwnerOnlyContainer().toEphemeralReply());
      return;
    }

    await interaction.deferUpdate();

    if (interaction.customId === "vedo_bot_offline_btn") {
      await this.setOfflineMode(true, interaction.user.id);
    } else if (interaction.customId === "vedo_bot_online_btn") {
      await this.setOfflineMode(false, interaction.user.id);
    }

    const updatedControl = await this.getBotControlContainer(interaction.guild);
    await interaction.editReply(updatedControl.toEditReply());
  }

  private async handleSlashCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const { commandName } = interaction;

    if (commandName === "bot") {
      if (!this.isBotOwner(interaction.user.id)) {
        await interaction.reply(this.getOwnerOnlyContainer().toEphemeralReply());
        return;
      }

      const sub = interaction.options.getSubcommand();

      if (sub === "durum") {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const islem = interaction.options.getString("islem", true);
        if (islem === "kapat") {
          await this.setOfflineMode(true, interaction.user.id);
        } else if (islem === "ac") {
          await this.setOfflineMode(false, interaction.user.id);
        }
        const controlContainer = await this.getBotControlContainer(interaction.guild);
        await interaction.editReply(controlContainer.toEditReply());
        return;
      }

      if (sub === "panel") {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const controlContainer = await this.getBotControlContainer(interaction.guild);

        if (interaction.channel && "send" in interaction.channel) {
          await interaction.channel.send(controlContainer.toReply());
        }

        const confirmContainer = new VedoContainerBuilder()
          .setAccentColor(VEDO_THEME_COLORS.success)
          .addTextDisplay(
            `### Kontrol Paneli Gönderildi\n` +
            `› *Bot kontrol paneli bu kanala başarıyla gönderildi.*`
          )
          .setFooter("Made by Noz");

        await interaction.editReply(confirmContainer.toEditReply());
        return;
      }
    }

    if (this.config.botOfflineMode) {
      await interaction.reply(this.getOfflineNoticeContainer().toEphemeralReply());
      return;
    }

    if (commandName === "whitelist") {
      if (!this.isServerOrBotOwner(interaction.user.id, interaction.guild)) {
        await interaction.reply(
          this.getUnauthorizedContainer(
            "Whitelist yönetimi yalnızca Sunucu Sahibi ve Bot Sahibi tarafından yapılabilir."
          ).toEphemeralReply()
        );
        return;
      }

      const sub = interaction.options.getSubcommand();
      if (sub === "liste") {
        await interaction.deferReply();
        const wlContainer = await this.getWhitelistContainer(interaction.guild);
        await interaction.editReply(wlContainer.toEditReply());
        return;
      }

      const kullanici = interaction.options.getUser("kullanici");
      const rol = interaction.options.getRole("rol");
      if (!kullanici && !rol) {
        const errContainer = new VedoContainerBuilder()
          .setAccentColor(VEDO_THEME_COLORS.danger)
          .addTextDisplay(
            `### Eksik Bilgi\n` +
            `› *Lütfen bir kullanıcı veya rol belirtiniz.*`
          )
          .setFooter("Made by Noz");
        await interaction.reply(errContainer.toEphemeralReply());
        return;
      }

      const mode = sub === "ekle" ? "ekle" : "cikar";
      const mongoSaved = await this.applyWhitelistChange(mode, kullanici?.id, rol?.id);

      const container = new VedoContainerBuilder()
        .setAccentColor(mode === "ekle" ? VEDO_THEME_COLORS.success : VEDO_THEME_COLORS.warning)
        .addTextDisplay(
          `### Whitelist Güncellendi\n` +
          `› **İşlem:** \`${mode === "ekle" ? "Eklendi" : "Çıkarıldı"}\`\n` +
          (kullanici ? `› **Kullanıcı:** <@${kullanici.id}>\n` : "") +
          (rol ? `› **Rol:** <@&${rol.id}>\n` : "") +
          `› **Kayıt:** ${mongoSaved ? "`Kalıcı (MongoDB + Config)`" : "`Config`"}\n` +
          `› **Kritik Kısıtlama:** *Whitelist üyeleri tüm bot komutlarını (/whitelist ve /bot hariç) kullanabilir; URL, Sunucu Adı/İkonu/Banner'ı, Bot Ekleme ve Webhook korumasına takılır.*`
        )
        .addSeparator(true, 1)
        .setFooter("Made by Noz");

      await interaction.reply(container.toReply());
      return;
    }

    if (commandName === "rolver") {
      await this.roleLimitManager.handleSlashCommand(interaction);
      return;
    }

    if (commandName === "mulakat") {
      if (!(await this.hasCommandAccess(interaction, PermissionsBitField.Flags.Administrator))) {
        await interaction.reply(this.getUnauthorizedContainer().toEphemeralReply());
        return;
      }
      const sub = interaction.options.getSubcommand();
      const rol = interaction.options.getRole("rol", true);

      if (rol.id === interaction.guildId || ("managed" in rol && rol.managed)) {
        const invalidContainer = new VedoContainerBuilder()
          .setAccentColor(VEDO_THEME_COLORS.danger)
          .addTextDisplay(
            `### Geçersiz Rol\n` +
            `› *@everyone veya entegrasyon/bot rolleri mülakat rolü olarak seçilemez.*`
          )
          .setFooter("Made by Noz");
        await interaction.reply(invalidContainer.toEphemeralReply());
        return;
      }

      if (sub === "verilecek-rol") {
        this.config.registeredRoleId = rol.id;
        this.ticketManager.updateConfig({ registeredRoleId: rol.id });
        this.auditGuard.updateFallbackRole(rol.id);
        this.saveConfig();

        const container = new VedoContainerBuilder()
          .setAccentColor(VEDO_THEME_COLORS.success)
          .addTextDisplay(
            `### Mülakat Verilecek Rol Güncellendi\n` +
            `› **Verilecek Rol:** <@&${rol.id}>\n` +
            `› **Alınacak Rol:** ${this.config.unregisteredRoleId ? `<@&${this.config.unregisteredRoleId}>` : "`Tanımlanmadı`"}\n` +
            `› *Mülakat kabul edildiğinde adaya bu rol otomatik olarak verilecektir.*`
          )
          .addSeparator(true, 1)
          .setFooter("Made by Noz");

        await interaction.reply(container.toReply());
        return;
      }

      if (sub === "alinacak-rol") {
        this.config.unregisteredRoleId = rol.id;
        this.ticketManager.updateConfig({ unregisteredRoleId: rol.id });
        this.saveConfig();

        const container = new VedoContainerBuilder()
          .setAccentColor(VEDO_THEME_COLORS.success)
          .addTextDisplay(
            `### Mülakat Alınacak Rol Güncellendi\n` +
            `› **Alınacak Rol:** <@&${rol.id}>\n` +
            `› **Verilecek Rol:** ${this.config.registeredRoleId ? `<@&${this.config.registeredRoleId}>` : "`Tanımlanmadı`"}\n` +
            `› *Yeni üyelere başlangıçta verilecek ve mülakat kabul edildiğinde adaydan otomatik olarak alınacaktır.*`
          )
          .addSeparator(true, 1)
          .setFooter("Made by Noz");

        await interaction.reply(container.toReply());
        return;
      }
    }

    if (commandName === "kayit") {
      if (!(await this.hasCommandAccess(interaction, PermissionsBitField.Flags.Administrator))) {
        await interaction.reply(this.getUnauthorizedContainer().toEphemeralReply());
        return;
      }
      const sub = interaction.options.getSubcommand();

      if (sub === "ayarla") {
        const uyeRolu = interaction.options.getRole("uye-rolu", true);
        const mulakatRolu = interaction.options.getRole("mulakat-rolu", true);
        const yetkiliRolu = interaction.options.getRole("yetkili-rolu");
        const kategori = interaction.options.getChannel("kategori");

        this.config.registeredRoleId = uyeRolu.id;
        this.config.unregisteredRoleId = mulakatRolu.id;
        if (yetkiliRolu) this.config.staffRoleId = yetkiliRolu.id;
        if (kategori) this.config.ticketCategoryId = kategori.id;

        this.ticketManager.updateConfig({
          registeredRoleId: uyeRolu.id,
          unregisteredRoleId: mulakatRolu.id,
          staffRoleId: this.config.staffRoleId,
          ticketCategoryId: this.config.ticketCategoryId
        });
        this.auditGuard.updateFallbackRole(uyeRolu.id);
        this.saveConfig();

        const container = new VedoContainerBuilder()
          .setAccentColor(VEDO_THEME_COLORS.success)
          .addTextDisplay(
            `### Kayıt & Mülakat Ayarları Güncellendi\n` +
            `› **Kayıtlı Üye Rolü:** <@&${uyeRolu.id}>\n` +
            `› **Mülakat Rolü:** <@&${mulakatRolu.id}>\n` +
            `› **Yetkili Rolü:** ${this.config.staffRoleId ? `<@&${this.config.staffRoleId}>` : "`Tanımlanmadı`"}\n` +
            `› **Mülakat Kategorisi:** ${this.config.ticketCategoryId ? `<#${this.config.ticketCategoryId}>` : "`Tanımlanmadı`"}\n` +
            `› *Ayarlar başarıyla kaydedildi ve yürürlüğe girdi.*`
          )
          .addSeparator(true, 1)
          .setFooter("Made by Noz");

        await interaction.reply(container.toReply());
        return;
      }

      if (sub === "kur") {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const kanal = interaction.options.getChannel("kanal", true);
        if ("send" in kanal) {
          const panel = await this.ticketManager.getPanelContainer(interaction.guild);
          await (kanal as TextChannel).send(panel.toReply());
          const okContainer = new VedoContainerBuilder()
            .setAccentColor(VEDO_THEME_COLORS.success)
            .addTextDisplay(
              `### Kayıt Paneli Kuruldu\n` +
              `› *Mülakat başvuru paneli <#${kanal.id}> kanalına başarıyla kuruldu.*`
            )
            .setFooter("Made by Noz");
          await interaction.editReply(okContainer.toEditReply());
        } else {
          const errContainer = new VedoContainerBuilder()
            .setAccentColor(VEDO_THEME_COLORS.danger)
            .addTextDisplay(
              `### Geçersiz Kanal\n` +
              `› *Lütfen geçerli bir metin kanalı seçiniz.*`
            )
            .setFooter("Made by Noz");
          await interaction.editReply(errContainer.toEditReply());
        }
        return;
      }

      if (sub === "bilgi") {
        await interaction.deferReply();
        const reg = this.config.registeredRoleId ? `<@&${this.config.registeredRoleId}>` : "`Tanımlanmadı`";
        const unreg = this.config.unregisteredRoleId ? `<@&${this.config.unregisteredRoleId}>` : "`Tanımlanmadı`";
        const staff = this.config.staffRoleId ? `<@&${this.config.staffRoleId}>` : "`Tanımlanmadı`";
        const cat = this.config.ticketCategoryId ? `<#${this.config.ticketCategoryId}>` : "`Tanımlanmadı`";

        const regName = this.config.registeredRoleId
          ? `@${interaction.guild?.roles.cache.get(this.config.registeredRoleId)?.name || this.config.registeredRoleId}`
          : "Tanımlanmadı";
        const unregName = this.config.unregisteredRoleId
          ? `@${interaction.guild?.roles.cache.get(this.config.unregisteredRoleId)?.name || this.config.unregisteredRoleId}`
          : "Tanımlanmadı";
        const staffName = this.config.staffRoleId
          ? `@${interaction.guild?.roles.cache.get(this.config.staffRoleId)?.name || this.config.staffRoleId}`
          : "Tanımlanmadı";
        const catName = this.config.ticketCategoryId
          ? `#${interaction.guild?.channels.cache.get(this.config.ticketCategoryId)?.name || this.config.ticketCategoryId}`
          : "Tanımlanmadı";

        const cardBuffer = await VedoThemeCard.generate({
          title: "GÜNCEL KAYIT YAPILANDIRMASI",
          greeting: "Querencia Kayıt Sistemi,",
          subtitle: "Sunucuda aktif olarak kullanılan mülakat rolleri ve kategori yapılandırması özeti.",
          accentColor: "#D4AF37",
          watermark: "QUERENCIA",
          iconUrl: interaction.guild?.iconURL({ extension: "png", size: 128 }) || undefined,
          columns: 2,
          items: [
            { icon: "crown", title: "Kayıtlı Üye Rolü", description: regName },
            { icon: "shield", title: "Mülakat Rolü", description: unregName },
            { icon: "user", title: "Yetkili Rolü", description: staffName },
            { icon: "file", title: "Mülakat Kategorisi", description: catName }
          ]
        });

        const infoContainer = new VedoContainerBuilder()
          .setAccentColor(VEDO_THEME_COLORS.gold)
          .setImageBuffer(cardBuffer, "vedo-kayit-bilgi.png")
          .addTextDisplay(
            `› **Üye:** ${reg}  •  **Mülakat:** ${unreg}\n` +
            `› **Yetkili:** ${staff}  •  **Kategori:** ${cat}`
          )
          .addSeparator(true, 1)
          .setFooter("Made by Noz");

        await interaction.editReply(infoContainer.toEditReply());
        return;
      }
    }

    if (commandName === "ticket") {
      if (!(await this.hasCommandAccess(interaction, PermissionsBitField.Flags.Administrator))) {
        await interaction.reply(this.getUnauthorizedContainer().toEphemeralReply());
        return;
      }
      const sub = interaction.options.getSubcommand();

      if (sub === "ayarla") {
        const kategori = interaction.options.getChannel("kategori", true);
        const yetkiliRolu = interaction.options.getRole("yetkili-rolu");
        const logKanali = interaction.options.getChannel("log-kanali");

        this.config.ticketCategoryId = kategori.id;
        if (yetkiliRolu) this.config.staffRoleId = yetkiliRolu.id;
        if (logKanali) this.config.logChannelId = logKanali.id;

        this.ticketManager.updateConfig({
          ticketCategoryId: kategori.id,
          staffRoleId: this.config.staffRoleId
        });
        if (logKanali) {
          this.auditGuard.updateLogChannel(logKanali.id);
        }
        this.saveConfig();

        const container = new VedoContainerBuilder()
          .setAccentColor(VEDO_THEME_COLORS.success)
          .addTextDisplay(
            `### Ticket Ayarları Güncellendi\n` +
            `› **Ticket Kategorisi:** <#${kategori.id}>\n` +
            `› **Yetkili Rolü:** ${this.config.staffRoleId ? `<@&${this.config.staffRoleId}>` : "`Tanımlanmadı`"}\n` +
            `› **Log Kanalı:** ${this.config.logChannelId ? `<#${this.config.logChannelId}>` : "`Tanımlanmadı`"}\n` +
            `› *Ticket ve mülakat oda yapılandırması kalıcı olarak kaydedildi.*`
          )
          .addSeparator(true, 1)
          .setFooter("Made by Noz");

        await interaction.reply(container.toReply());
        return;
      }

      if (sub === "kur") {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const kanal = interaction.options.getChannel("kanal", true);
        if ("send" in kanal) {
          const panel = await this.ticketManager.getPanelContainer(interaction.guild);
          await (kanal as TextChannel).send(panel.toReply());
          const okContainer = new VedoContainerBuilder()
            .setAccentColor(VEDO_THEME_COLORS.success)
            .addTextDisplay(
              `### Ticket Paneli Kuruldu\n` +
              `› *Mülakat ve ticket paneli <#${kanal.id}> kanalına başarıyla kuruldu.*`
            )
            .setFooter("Made by Noz");
          await interaction.editReply(okContainer.toEditReply());
        } else {
          const errContainer = new VedoContainerBuilder()
            .setAccentColor(VEDO_THEME_COLORS.danger)
            .addTextDisplay(
              `### Geçersiz Kanal\n` +
              `› *Lütfen geçerli bir metin kanalı seçiniz.*`
            )
            .setFooter("Made by Noz");
          await interaction.editReply(errContainer.toEditReply());
        }
        return;
      }

      if (sub === "kapat") {
        if (interaction.channel && "delete" in interaction.channel) {
          const closingContainer = new VedoContainerBuilder()
            .setAccentColor(VEDO_THEME_COLORS.warning)
            .addTextDisplay(
              `### Oda Kapatılıyor\n` +
              `› *Bu mülakat/ticket odası 5 saniye içerisinde siliniyor.*`
            )
            .setFooter("Made by Noz");
          await interaction.reply(closingContainer.toReply());
          setTimeout(() => {
            interaction.channel?.delete().catch(() => {});
          }, 5000);
        } else {
          const errContainer = new VedoContainerBuilder()
            .setAccentColor(VEDO_THEME_COLORS.danger)
            .addTextDisplay(
              `### İşlem Başarısız\n` +
              `› *Bu komut yalnızca silinebilir kanallarda çalıştırılabilir.*`
            )
            .setFooter("Made by Noz");
          await interaction.reply(errContainer.toEphemeralReply());
        }
        return;
      }
    }

    if (commandName === "guard") {
      const sub = interaction.options.getSubcommand();

      if (sub === "whitelist") {
        if (!this.isServerOrBotOwner(interaction.user.id, interaction.guild)) {
          await interaction.reply(
            this.getUnauthorizedContainer(
              "Whitelist yönetimi yalnızca Sunucu Sahibi ve Bot Sahibi tarafından yapılabilir."
            ).toEphemeralReply()
          );
          return;
        }

        const islem = interaction.options.getString("islem", true);
        const kullanici = interaction.options.getUser("kullanici");
        const rol = interaction.options.getRole("rol");

        if (!kullanici && !rol) {
          const errContainer = new VedoContainerBuilder()
            .setAccentColor(VEDO_THEME_COLORS.danger)
            .addTextDisplay(
              `### Eksik Bilgi\n` +
              `› *Lütfen bir kullanıcı veya rol belirtiniz.*`
            )
            .setFooter("Made by Noz");
          await interaction.reply(errContainer.toEphemeralReply());
          return;
        }

        const mode = islem === "ekle" ? "ekle" : "cikar";
        const mongoSaved = await this.applyWhitelistChange(mode, kullanici?.id, rol?.id);

        const container = new VedoContainerBuilder()
          .setAccentColor(VEDO_THEME_COLORS.success)
          .addTextDisplay(
            `### Whitelist Güncellendi\n` +
            `› **İşlem:** \`${mode === "ekle" ? "Eklendi" : "Çıkarıldı"}\`\n` +
            (kullanici ? `› **Kullanıcı:** <@${kullanici.id}>\n` : "") +
            (rol ? `› **Rol:** <@&${rol.id}>\n` : "") +
            `› **Kayıt:** ${mongoSaved ? "`Kalıcı (MongoDB + Config)`" : "`Config`"}\n` +
            `› *Muafiyet listesi başarıyla güncellendi (URL, Ad/İkon/Banner, Bot Ekleme ve Webhook korumaları whitelist için de aktiftir).*`
          )
          .addSeparator(true, 1)
          .setFooter("Made by Noz");

        await interaction.reply(container.toReply());
        return;
      }

      if (!(await this.hasCommandAccess(interaction, PermissionsBitField.Flags.Administrator))) {
        await interaction.reply(this.getUnauthorizedContainer().toEphemeralReply());
        return;
      }

      if (sub === "ayarla") {
        const logKanali = interaction.options.getChannel("log-kanali");
        const sesKanali = interaction.options.getChannel("ses-kanali");
        const banLimit = interaction.options.getInteger("ban-limit");
        const timeoutLimit = interaction.options.getInteger("timeout-limit");

        if (logKanali) {
          this.config.logChannelId = logKanali.id;
          this.auditGuard.updateLogChannel(logKanali.id);
        }
        if (sesKanali) {
          this.config.voiceChannelId = sesKanali.id;
          if (interaction.guildId) {
            await this.voiceManager.join(interaction.guildId, sesKanali.id);
          }
        }
        if (banLimit) this.config.limits.ban.limit = banLimit;
        if (timeoutLimit) this.config.limits.timeout.limit = timeoutLimit;

        this.saveConfig();

        const container = new VedoContainerBuilder()
          .setAccentColor(VEDO_THEME_COLORS.success)
          .addTextDisplay(
            `### Guard Ayarları Güncellendi\n` +
            `› **Log Kanalı:** ${this.config.logChannelId ? `<#${this.config.logChannelId}>` : "`Tanımlanmadı`"}\n` +
            `› **7/24 Ses Kanalı:** ${this.config.voiceChannelId ? `<#${this.config.voiceChannelId}>` : "`Tanımlanmadı`"}\n` +
            `› **Ban Limiti:** \`${this.config.limits.ban.limit} Ban / 10 Saniye\`\n` +
            `› **Timeout Limiti:** \`${this.config.limits.timeout.limit} Timeout / 10 Saniye\`\n` +
            `› *Guard limit ve kanal ayarları kalıcı olarak kaydedildi.*`
          )
          .addSeparator(true, 1)
          .setFooter("Made by Noz");

        await interaction.reply(container.toReply());
        return;
      }

      if (sub === "limitler") {
        await interaction.deferReply();
        const limitsContainer = await this.getLimitsContainer(interaction.guild);
        await interaction.editReply(limitsContainer.toEditReply());
        return;
      }
    }

    if (commandName === "emojiyukle") {
      if (!interaction.guild) {
        return;
      }

      if (!(await this.hasCommandAccess(interaction, PermissionsBitField.Flags.ManageGuildExpressions))) {
        await interaction.reply(
          this.getUnauthorizedContainer(
            "Bu komutu kullanabilmek için İfadeleri Yönet veya Whitelist yetkisine sahip olmalısınız."
          ).toEphemeralReply()
        );
        return;
      }

      const botMember = interaction.guild.members.me;
      if (!botMember?.permissions.has(PermissionsBitField.Flags.ManageGuildExpressions)) {
        const permContainer = new VedoContainerBuilder()
          .setAccentColor(VEDO_THEME_COLORS.danger)
          .addTextDisplay(
            `### Yetki Eksik\n` +
            `› *Botun emoji yükleyebilmesi için sunucuda \`İfadeleri Yönet\` yetkisine sahip olması gerekir.*`
          )
          .setFooter("Made by Noz");
        await interaction.reply(permContainer.toEphemeralReply());
        return;
      }

      const dosya = interaction.options.getAttachment("dosya", true);
      await interaction.deferReply();

      const deliverReply = async (container: VedoContainerBuilder): Promise<void> => {
        try {
          await interaction.editReply(container.toEditReply());
        } catch {
          if (interaction.channel && "send" in interaction.channel) {
            await (interaction.channel as TextChannel).send(container.toReply()).catch(() => {});
          }
        }
      };

      try {
        const parsed = await VedoEmojiUploader.parseAttachmentFile(
          dosya,
          VedoEmojiUploader.DEFAULT_EMOJI_NAME
        );

        if (parsed.items.length === 0) {
          const emptyContainer = new VedoContainerBuilder()
            .setAccentColor(VEDO_THEME_COLORS.warning)
            .addTextDisplay(
              `### Geçerli Görsel Bulunamadı\n` +
              `› *Seçilen dosyada geçerli bir görsel (PNG, JPG, WEBP, GIF) bulunamadı.*`
            )
            .setFooter("Made by Noz");
          await deliverReply(emptyContainer);
          return;
        }

        const progressContainer = new VedoContainerBuilder()
          .setAccentColor(VEDO_THEME_COLORS.gold)
          .addTextDisplay(
            `### Toplu Emoji Yükleniyor\n` +
            `› **Toplam:** \`${parsed.items.length}\` emoji \`querencia\` adıyla yükleniyor — *lütfen bekleyiniz.*`
          )
          .setFooter("Made by Noz");
        await interaction.editReply(progressContainer.toEditReply()).catch(() => {});

        const result = await VedoEmojiUploader.uploadBatch(
          interaction.guild,
          parsed.items,
          parsed.truncatedCount,
          async (progress) => {
            const liveContainer = new VedoContainerBuilder()
              .setAccentColor(VEDO_THEME_COLORS.gold)
              .addTextDisplay(
                `### Toplu Emoji Yükleniyor\n` +
                `› **İlerleme:** \`${progress.processed} / ${progress.total}\`  •  **Başarılı:** \`${progress.succeeded}\`  •  **Başarısız:** \`${progress.failed}\`\n` +
                `› *${progress.statusNote || "Emojiler querencia adıyla sırayla yükleniyor..."}*`
              )
              .setFooter("Made by Noz");
            await interaction.editReply(liveContainer.toEditReply()).catch(() => {});
          }
        );
        const reportContainer = await VedoEmojiUploader.buildResultContainer(
          interaction.guild,
          result
        );
        await deliverReply(reportContainer);
      } catch (err: any) {
        const errContainer = new VedoContainerBuilder()
          .setAccentColor(VEDO_THEME_COLORS.danger)
          .addTextDisplay(
            `### Emoji Yükleme Başarısız\n` +
            `› **Detay:** ${err?.message || "Dosya işlenirken beklenmeyen bir hata oluştu."}`
          )
          .setFooter("Made by Noz");
        await deliverReply(errContainer);
      }
      return;
    }

    if (commandName === "tweet") {
      const mesaj = interaction.options.getString("mesaj", true);
      const gorsel = interaction.options.getAttachment("gorsel");
      const member = interaction.member as GuildMember;
      const displayName = member?.displayName || interaction.user.displayName || interaction.user.username;
      const username = interaction.user.username;
      const avatarUrl = interaction.user.displayAvatarURL({ extension: "png", size: 128 });

      const months = ["Oca", "Şub", "Mar", "Nis", "May", "Haz", "Tem", "Ağu", "Eyl", "Eki", "Kas", "Ara"];
      const now = new Date();
      const hours = String(now.getHours()).padStart(2, "0");
      const minutes = String(now.getMinutes()).padStart(2, "0");
      const day = now.getDate();
      const month = months[now.getMonth()];
      const year = now.getFullYear();
      const timeStr = `${hours}:${minutes}`;
      const dateStr = `${day} ${month} ${year}`;

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      try {
        const imageBuffer = await VedoTweetCard.generate({
          displayName,
          username,
          avatarUrl,
          text: mesaj,
          timeStr,
          dateStr,
          imageUrl: gorsel?.url
        });

        if (interaction.channel && "send" in interaction.channel) {
          await (interaction.channel as TextChannel).send({
            files: [{ attachment: imageBuffer, name: "tweet.png" }]
          });
        }

        const tweetOk = new VedoContainerBuilder()
          .setAccentColor(VEDO_THEME_COLORS.success)
          .addTextDisplay(
            `### Tweet Paylaşıldı\n` +
            `› *Tweet görseliniz kanala başarıyla gönderildi.*`
          )
          .setFooter("Made by Noz");

        await interaction.editReply(tweetOk.toEditReply());
      } catch {
        const tweetErr = new VedoContainerBuilder()
          .setAccentColor(VEDO_THEME_COLORS.danger)
          .addTextDisplay(
            `### Tweet Gönderilemedi\n` +
            `› *Tweet görseli oluşturulurken bir hata meydana geldi.*`
          )
          .setFooter("Made by Noz");

        await interaction.editReply(tweetErr.toEditReply());
      }
      return;
    }

    if (commandName === "giris-cikis") {
      if (!(await this.hasCommandAccess(interaction, PermissionsBitField.Flags.Administrator))) {
        await interaction.reply(this.getUnauthorizedContainer().toEphemeralReply());
        return;
      }
      const sub = interaction.options.getSubcommand();

      if (sub === "liste") {
        if (!interaction.guild) return;
        await interaction.deferReply();

        const joinCount = this.memberEvents.filter((ev) => ev.type === "giris").length;
        const leaveCount = this.memberEvents.filter((ev) => ev.type === "cikis").length;

        const cardBuffer = await VedoThemeCard.generate({
          title: "SUNUCU GİRİŞ & ÇIKIŞ KAYITLARI",
          greeting: "Querencia Üye Hareketleri,",
          subtitle: "Sunucuya katılan ve ayrılan son üyelerin anlık izleme ve istatistik özeti.",
          accentColor: "#D4AF37",
          watermark: "QUERENCIA",
          iconUrl: interaction.guild.iconURL({ extension: "png", size: 128 }) || undefined,
          columns: 2,
          items: [
            { icon: "users", title: "Toplam Üye", description: `${interaction.guild.memberCount} üye` },
            { icon: "check", title: "Son Katılımlar", description: `${joinCount} üye katıldı`, accent: "#22C55E" },
            { icon: "cross", title: "Son Ayrılmalar", description: `${leaveCount} üye ayrıldı`, accent: "#EF4444" },
            { icon: "list", title: "Son Hareketler", description: `Son ${this.memberEvents.length} kayıt` }
          ]
        });

        let listContent = "";
        if (this.memberEvents.length === 0) {
          listContent = "› *Henüz kaydedilmiş yeni giriş veya çıkış hareketi bulunmuyor.*";
        } else {
          listContent = this.memberEvents
            .map((ev) => {
              const marker = ev.type === "giris" ? "● **Katıldı:**" : "● **Ayrıldı:**";
              const accInfo = ev.accountCreatedSec ? ` • Hesap: <t:${ev.accountCreatedSec}:d>` : "";
              return `› ${marker} <@${ev.userId}> (\`${ev.userTag}\`)${accInfo} — <t:${Math.floor(ev.timestamp / 1000)}:R>`;
            })
            .join("\n");
        }

        const listContainer = new VedoContainerBuilder()
          .setAccentColor(VEDO_THEME_COLORS.gold)
          .setImageBuffer(cardBuffer, "vedo-giris-cikis.png")
          .addTextDisplay(listContent)
          .addSeparator(true, 1)
          .setFooter("Made by Noz");

        await interaction.editReply(listContainer.toEditReply());
        return;
      }

      if (sub === "ayarla") {
        const kanal = interaction.options.getChannel("kanal", true);
        if (interaction.guildId && this.config.guildId !== interaction.guildId) {
          this.config.guildId = interaction.guildId;
        }
        this.config.joinLeaveChannelId = kanal.id;
        this.saveConfig();
        const kalici = await VedoDatabase.saveJoinLeaveChannel(this.config.guildId, kanal.id);

        const resolved = interaction.guild ? await this.resolveJoinLeaveChannel(interaction.guild) : null;
        const yetkiDurumu = resolved
          ? "`Hazır (Görüntüleme + Mesaj Gönderme yetkisi var)`"
          : "`Bot bu kanalı göremiyor veya mesaj gönderemiyor!`";

        const setupContainer = new VedoContainerBuilder()
          .setAccentColor(resolved ? VEDO_THEME_COLORS.success : VEDO_THEME_COLORS.warning)
          .addTextDisplay(
            `### Giriş - Çıkış Kanalı Ayarlandı\n` +
            `› **Bildirim Kanalı:** <#${kanal.id}>\n` +
            `› **Kanal Durumu:** ${yetkiDurumu}\n` +
            `› **Kayıt:** ${kalici ? "`Kalıcı (MongoDB)`" : "`Geçici — MongoDB bağlı değil, bot yeniden başlarsa sıfırlanır`"}\n` +
            `› *Sunucuya katılan veya ayrılan tüm üyeler bu kanala bildirilecektir.*`
          )
          .addSeparator(true, 1)
          .setFooter("Made by Noz");

        await interaction.reply(setupContainer.toReply());
        return;
      }

      if (sub === "kapat") {
        this.config.joinLeaveChannelId = undefined;
        this.saveConfig();
        await VedoDatabase.saveJoinLeaveChannel(this.config.guildId, null);

        const closeContainer = new VedoContainerBuilder()
          .setAccentColor(VEDO_THEME_COLORS.danger)
          .addTextDisplay(
            `### Giriş - Çıkış Bildirimleri Kapatıldı\n` +
            `› *Otomatik giriş ve çıkış bildirimleri devre dışı bırakıldı.*`
          )
          .addSeparator(true, 1)
          .setFooter("Made by Noz");

        await interaction.reply(closeContainer.toReply());
        return;
      }
    }

    if (commandName === "ses") {
      if (!(await this.hasCommandAccess(interaction, PermissionsBitField.Flags.Administrator))) {
        await interaction.reply(this.getUnauthorizedContainer().toEphemeralReply());
        return;
      }
      const sub = interaction.options.getSubcommand();
      if (sub === "afk") {
        const kanal = interaction.options.getChannel("kanal");
        const durum = interaction.options.getBoolean("durum");

        if (durum === false) {
          this.config.afkMuteEnabled = false;
          this.saveConfig();

          const disableContainer = new VedoContainerBuilder()
            .setAccentColor(VEDO_THEME_COLORS.danger)
            .addTextDisplay(
              `### AFK Susturma Devre Dışı Bırakıldı\n` +
              `› **Durum:** \`Kapalı\`\n` +
              `› *Artık AFK odasına geçen kullanıcılar otomatik olarak susturulmayacaktır.*`
            )
            .addSeparator(true, 1)
            .setFooter("Made by Noz");

          await interaction.reply(disableContainer.toReply());
          return;
        }

        const targetId = kanal ? kanal.id : this.config.afkChannelId || interaction.guild?.afkChannelId;

        if (!targetId) {
          const errContainer = new VedoContainerBuilder()
            .setAccentColor(VEDO_THEME_COLORS.danger)
            .addTextDisplay(
              `### AFK Odası Bulunamadı\n` +
              `› *Sunucuda tanımlı bir Discord AFK odası bulunamadı. Lütfen kanal belirtiniz:* \`/ses afk kanal:[#kanal]\``
            )
            .setFooter("Made by Noz");
          await interaction.reply(errContainer.toEphemeralReply());
          return;
        }

        this.config.afkChannelId = targetId;
        this.config.afkMuteEnabled = true;
        this.saveConfig();

        let affectedCount = 0;
        const afkChannel = interaction.guild?.channels.cache.get(targetId);
        if (afkChannel && afkChannel.isVoiceBased()) {
          for (const [, voiceMember] of afkChannel.members) {
            if (!voiceMember.voice.serverMute) {
              await voiceMember.voice.setMute(true, "VedoGuard AFK Odası Otomatik Susturma").catch(() => {});
              affectedCount++;
            }
          }
        }

        const successContainer = new VedoContainerBuilder()
          .setAccentColor(VEDO_THEME_COLORS.success)
          .addTextDisplay(
            `### AFK Otomatik Susturma Aktif Edildi\n` +
            `› **AFK Kanalı:** <#${targetId}>\n` +
            `› **Sistem Durumu:** \`Aktif (Sunucu Geneli Susturma)\`\n` +
            `› **Mevcut Susturulan Üye:** \`${affectedCount}\`\n` +
            `› *Bu odaya geçen tüm kullanıcılar otomatik olarak susturulacaktır.*`
          )
          .addSeparator(true, 1)
          .setFooter("Made by Noz");

        await interaction.reply(successContainer.toReply());
        return;
      }
    }

    if (commandName === "kayit-paneli") {
      if (!(await this.hasCommandAccess(interaction, PermissionsBitField.Flags.Administrator))) {
        await interaction.reply(this.getUnauthorizedContainer().toEphemeralReply());
        return;
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const panel = await this.ticketManager.getPanelContainer(interaction.guild);
      if (interaction.channel && "send" in interaction.channel) {
        await interaction.channel.send(panel.toReply());
      }
      const confirmContainer = new VedoContainerBuilder()
        .setAccentColor(VEDO_THEME_COLORS.success)
        .addTextDisplay(
          `### Mülakat Paneli Oluşturuldu\n` +
          `› *Başvuru paneli bu kanala başarıyla gönderildi.*`
        )
        .setFooter("Made by Noz");
      await interaction.editReply(confirmContainer.toEditReply());
      return;
    }

    if (commandName === "ses-paneli") {
      if (!interaction.guild) return;
      if (!(await this.hasCommandAccess(interaction, PermissionsBitField.Flags.Administrator))) {
        await interaction.reply(this.getUnauthorizedContainer().toEphemeralReply());
        return;
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const panel = await this.voiceManager.getStatusContainer(interaction.guild);
      if (interaction.channel && "send" in interaction.channel) {
        await interaction.channel.send(panel.toReply());
      }
      const confirmContainer = new VedoContainerBuilder()
        .setAccentColor(VEDO_THEME_COLORS.success)
        .addTextDisplay(
          `### Ses Kontrol Paneli Oluşturuldu\n` +
          `› *7/24 ses kontrol paneli bu kanala başarıyla gönderildi.*`
        )
        .setFooter("Made by Noz");
      await interaction.editReply(confirmContainer.toEditReply());
      return;
    }

    if (commandName === "sil") {
      if (!(await this.hasCommandAccess(interaction, PermissionsBitField.Flags.ManageMessages))) {
        await interaction.reply(
          this.getUnauthorizedContainer(
            "Bu komutu kullanabilmek için Mesajları Yönet veya Whitelist yetkisine sahip olmalısınız."
          ).toEphemeralReply()
        );
        return;
      }
      const amount = interaction.options.getInteger("sayi", true);
      if (interaction.channel && "bulkDelete" in interaction.channel) {
        try {
          const deleted = await interaction.channel.bulkDelete(amount, true);
          const successContainer = new VedoContainerBuilder()
            .setAccentColor(VEDO_THEME_COLORS.success)
            .addTextDisplay(
              `### Mesaj Temizleme Tamamlandı\n` +
              `› **Silinen Mesaj Sayısı:** \`${deleted.size}\`\n` +
              `› **İşlemi Yapan:** <@${interaction.user.id}>\n` +
              `› *14 günden eski mesajlar Discord politikası gereği toplu silinemez.*`
            )
            .addSeparator(true, 1)
            .setFooter("Made by Noz");

          await interaction.reply(successContainer.toReply());
          setTimeout(() => {
            interaction.deleteReply().catch(() => {});
          }, 5000);
        } catch {
          const errContainer = new VedoContainerBuilder()
            .setAccentColor(VEDO_THEME_COLORS.danger)
            .addTextDisplay(
              `### İşlem Başarısız\n` +
              `› *Mesajlar silinirken bir hata oluştu.*`
            )
            .setFooter("Made by Noz");
          await interaction.reply(errContainer.toEphemeralReply());
        }
      }
      return;
    }

    if (commandName === "limitler") {
      await interaction.deferReply();
      const limitsContainer = await this.getLimitsContainer(interaction.guild);
      await interaction.editReply(limitsContainer.toEditReply());
      return;
    }

    if (commandName === "yardim") {
      await interaction.deferReply();
      const helpContainer = await this.getHelpContainer(interaction.guild);
      await interaction.editReply(helpContainer.toEditReply());
      return;
    }

    if (commandName === "ping") {
      const pingContainer = new VedoContainerBuilder()
        .setAccentColor(VEDO_THEME_COLORS.gold)
        .addTextDisplay(
          `### Sistem Gecikmesi\n` +
          `› **WebSocket Gecikmesi:** \`${this.client.ws.ping}ms\`\n` +
          `› **Mesaj Yanıt Süresi:** \`${Math.abs(Date.now() - interaction.createdTimestamp)}ms\``
        )
        .addSeparator(true, 1)
        .setFooter("Made by Noz");
      await interaction.reply(pingContainer.toReply());
      return;
    }

    if (commandName === "kapat") {
      await this.handleServerLockCommand(interaction, "kapat");
      return;
    }

    if (commandName === "aç") {
      await this.handleServerLockCommand(interaction, "ac");
      return;
    }

    if (commandName === "oda") {
      await this.handleOdaCommand(interaction);
      return;
    }

    if (commandName === "otorol") {
      await this.handleOtorolCommand(interaction);
      return;
    }
  }

  public async handleOdaCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!interaction.guild) {
      return;
    }
    if (!(await this.hasCommandAccess(interaction, PermissionsBitField.Flags.Administrator))) {
      await interaction.reply(this.getUnauthorizedContainer().toEphemeralReply());
      return;
    }

    const sub = interaction.options.getSubcommand();
    if (sub === "ayarla") {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const kanal = interaction.options.getChannel("kanal");
      const kategori = interaction.options.getChannel("kategori");
      const varsayilanLimit = interaction.options.getInteger("varsayilan-limit");

      const { settings, persisted } = await this.privateRoomManager.configure(interaction.guild, {
        creatorChannelId: kanal ? kanal.id : undefined,
        categoryId: kategori ? kategori.id : undefined,
        defaultUserLimit: varsayilanLimit !== null ? varsayilanLimit : undefined,
        autoCreateCreatorChannel: !kanal
      });

      const okContainer = new VedoContainerBuilder()
        .setAccentColor(VEDO_THEME_COLORS.white)
        .addTextDisplay(
          `### Özel Ses Odası Ayarları Güncellendi\n` +
          `› **Oda Oluştur Kanalı:** ${settings.creatorChannelId ? `<#${settings.creatorChannelId}>` : "`Buton modu`"}\n` +
          `› **Oda Kategorisi:** ${settings.categoryId ? `<#${settings.categoryId}>` : "`Varsayılan`"}\n` +
          `› **Varsayılan Limit:** \`${settings.defaultUserLimit ? `${settings.defaultUserLimit} Kişi` : "Sınırsız"}\`\n` +
          `› **Kayıt:** ${persisted ? "`Kalıcı (MongoDB / JSON)`" : "`Geçici Bellek`"}\n` +
          `› *Paneli kanala göndermek için \`/oda kur\` komutunu kullanabilirsiniz.*`
        )
        .addSeparator(true, 1)
        .setFooter("Made by Noz");

      await interaction.editReply(okContainer.toEditReply());
      return;
    }

    if (sub === "kur") {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const ozelKanal = (interaction.options.getChannel("kanal") as TextChannel | null) || null;
      const setupResult = await this.privateRoomManager.setupRoomSystem(
        interaction.guild,
        ozelKanal
      );
      if (!setupResult.ok) {
        const errContainer = new VedoContainerBuilder()
          .setAccentColor(VEDO_THEME_COLORS.danger)
          .addTextDisplay(`### Özel Oda Kurulamadı\n› *${setupResult.reason}*`)
          .setFooter("Made by Noz");
        await interaction.editReply(errContainer.toEditReply());
        return;
      }

      const confirmContainer = new VedoContainerBuilder()
        .setAccentColor(VEDO_THEME_COLORS.white)
        .addTextDisplay(
          `### Özel Oda Sistemi Kuruldu\n` +
          `› **Kategori:** ${setupResult.categoryId ? `<#${setupResult.categoryId}>` : "`Varsayılan`"}\n` +
          `› **Menü Kanalı:** <#${setupResult.menuChannel.id}>\n` +
          `› **Oda Oluştur Kanalı:** ${setupResult.creatorChannelId ? `<#${setupResult.creatorChannelId}>` : "`Tanımsız`"}\n` +
          `› **Kayıt:** ${setupResult.persisted ? "`Kalıcı (MongoDB / JSON)`" : "`Geçici Bellek`"}`
        )
        .addSeparator(true, 1)
        .setFooter("Made by Noz");
      await interaction.editReply(confirmContainer.toEditReply());
    }
  }

  public async handleOtorolCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!interaction.guild) {
      return;
    }
    if (!(await this.hasCommandAccess(interaction, PermissionsBitField.Flags.Administrator))) {
      await interaction.reply(this.getUnauthorizedContainer().toEphemeralReply());
      return;
    }

    const sub = interaction.options.getSubcommand();
    if (sub === "ekle") {
      const rol = interaction.options.getRole("rol", true) as Role;
      const added = await this.autoRoleManager.addRole(interaction.guild, rol);
      if (!added.ok) {
        const errContainer = new VedoContainerBuilder()
          .setAccentColor(VEDO_THEME_COLORS.danger)
          .addTextDisplay(`### Rol Eklenemedi\n› *${added.reason}*`)
          .setFooter("Made by Noz");
        await interaction.reply(errContainer.toEphemeralReply());
        return;
      }

      const okContainer = new VedoContainerBuilder()
        .setAccentColor(VEDO_THEME_COLORS.white)
        .addTextDisplay(
          `### Otomatik Rol Eklendi\n` +
          `› **Eklenen Rol:** <@&${rol.id}>\n` +
          `› **Toplam Panel Rolü:** \`${added.count}\`\n` +
          `› **Kayıt:** ${added.persisted ? "`Kalıcı (MongoDB / JSON)`" : "`Geçici Bellek`"}`
        )
        .addSeparator(true, 1)
        .setFooter("Made by Noz");
      await interaction.reply(okContainer.toReply());
      return;
    }

    if (sub === "cikar") {
      const rol = interaction.options.getRole("rol", true);
      const removed = await this.autoRoleManager.removeRole(interaction.guild.id, rol.id);
      if (!removed.ok) {
        const errContainer = new VedoContainerBuilder()
          .setAccentColor(VEDO_THEME_COLORS.danger)
          .addTextDisplay(`### Rol Çıkarılamadı\n› *${removed.reason}*`)
          .setFooter("Made by Noz");
        await interaction.reply(errContainer.toEphemeralReply());
        return;
      }

      const okContainer = new VedoContainerBuilder()
        .setAccentColor(VEDO_THEME_COLORS.white)
        .addTextDisplay(
          `### Otomatik Rol Çıkarıldı\n` +
          `› **Çıkarılan Rol:** <@&${rol.id}>\n` +
          `› **Kalan Panel Rolü:** \`${removed.count}\``
        )
        .addSeparator(true, 1)
        .setFooter("Made by Noz");
      await interaction.reply(okContainer.toReply());
      return;
    }

    if (sub === "liste") {
      await interaction.deferReply();
      const listContainer = await this.autoRoleManager.getListContainer(interaction.guild);
      await interaction.editReply(listContainer.toEditReply());
      return;
    }

    if (sub === "alinacak-rol") {
      const rol = interaction.options.getRole("rol", true) as Role;
      const updated = await this.autoRoleManager.setRemoveRole(interaction.guild, rol);
      if (!updated.ok) {
        const errContainer = new VedoContainerBuilder()
          .setAccentColor(VEDO_THEME_COLORS.danger)
          .addTextDisplay(`### Alınacak Rol Ayarlanamadı\n› *${updated.reason}*`)
          .setFooter("Made by Noz");
        await interaction.reply(errContainer.toEphemeralReply());
        return;
      }

      const okContainer = new VedoContainerBuilder()
        .setAccentColor(VEDO_THEME_COLORS.white)
        .addTextDisplay(
          `### Otomatik Rol Alınacak Rol Güncellendi\n` +
          `› **Alınacak Rol:** <@&${rol.id}>\n` +
          `› **Kayıt:** ${updated.persisted ? "`Kalıcı (MongoDB / JSON)`" : "`Geçici Bellek`"}\n` +
          `› *Üyeler otomatik rol butonuna veya mesaj tepkisine tıklayıp rol aldığında bu rol üzerlerinden otomatik kaldırılacaktır.*`
        )
        .addSeparator(true, 1)
        .setFooter("Made by Noz");
      await interaction.reply(okContainer.toReply());
      return;
    }

    if (sub === "kur") {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const hedefKanal = (interaction.options.getChannel("kanal") || interaction.channel) as TextChannel | null;
      if (!hedefKanal || !("send" in hedefKanal)) {
        const errContainer = new VedoContainerBuilder()
          .setAccentColor(VEDO_THEME_COLORS.danger)
          .addTextDisplay(`### Geçersiz Kanal\n› *Lütfen geçerli bir metin kanalı seçiniz.*`)
          .setFooter("Made by Noz");
        await interaction.editReply(errContainer.toEditReply());
        return;
      }

      const baslik = interaction.options.getString("baslik") || undefined;
      const aciklama = interaction.options.getString("aciklama") || undefined;
      if (baslik !== undefined || aciklama !== undefined) {
        await this.autoRoleManager.setPanelMetadata(interaction.guild.id, baslik, aciklama);
      }

      const panelContainer = await this.autoRoleManager.getPanelContainer(interaction.guild, baslik);
      await hedefKanal.send(panelContainer.toReply());

      const confirmContainer = new VedoContainerBuilder()
        .setAccentColor(VEDO_THEME_COLORS.white)
        .addTextDisplay(
          `### Otomatik Rol Paneli Kuruldu\n` +
          `› *Rol alma paneli <#${hedefKanal.id}> kanalına başarıyla gönderildi.*`
        )
        .addSeparator(true, 1)
        .setFooter("Made by Noz");
      await interaction.editReply(confirmContainer.toEditReply());
      return;
    }

    const buildErrorContainer = (title: string, detail: string) =>
      new VedoContainerBuilder()
        .setAccentColor(VEDO_THEME_COLORS.danger)
        .addTextDisplay(`### ${title}\n› *${detail}*`)
        .setFooter("Made by Noz");

    if (sub === "tepki-ekle") {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const mesajInput = interaction.options.getString("mesaj", true);
      const emojiInput = interaction.options.getString("emoji", true);
      const rol = interaction.options.getRole("rol", true) as Role;

      const parsedRef = this.autoRoleManager.parseMessageReference(
        interaction.guild.id,
        mesajInput,
        interaction.channelId
      );
      if (!parsedRef.ok) {
        await interaction.editReply(
          buildErrorContainer("Geçersiz Mesaj", parsedRef.reason).toEditReply()
        );
        return;
      }

      const result = await this.autoRoleManager.addReactionBinding(interaction.guild, {
        channelId: parsedRef.channelId,
        messageId: parsedRef.messageId,
        emojiInput,
        role: rol
      });
      if (!result.ok) {
        await interaction.editReply(
          buildErrorContainer("Tepki Rolü Eklenemedi", result.reason).toEditReply()
        );
        return;
      }

      const okContainer = new VedoContainerBuilder()
        .setAccentColor(VEDO_THEME_COLORS.white)
        .addTextDisplay(
          `### Tepki Rolü Bağlandı\n` +
          `› **Mesaj:** [Mesaja Git](https://discord.com/channels/${interaction.guild.id}/${result.binding.channelId}/${result.binding.messageId})\n` +
          `› **Emoji:** ${result.binding.emojiDisplay}\n` +
          `› **Verilecek Rol:** <@&${result.binding.roleId}>\n` +
          `› **Bot Tepkisi:** ${result.reactedByBot ? "`Eklendi`" : "`Mevcut tepki dinleniyor`"}\n` +
          `› **Kayıt:** ${result.persisted ? "`Kalıcı (MongoDB / JSON)`" : "`Geçici Bellek`"}\n` +
          `› *Bu tepkiye tıklayan üyelere rol otomatik verilir; tepkiyi kaldırdıklarında geri alınır.*`
        )
        .addSeparator(true, 1)
        .setFooter("Made by Noz");
      await interaction.editReply(okContainer.toEditReply());
      return;
    }

    if (sub === "tepki-cikar") {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const mesajInput = interaction.options.getString("mesaj", true);
      const emojiInput = interaction.options.getString("emoji", true);

      const parsedRef = this.autoRoleManager.parseMessageReference(
        interaction.guild.id,
        mesajInput,
        interaction.channelId
      );
      if (!parsedRef.ok) {
        await interaction.editReply(
          buildErrorContainer("Geçersiz Mesaj", parsedRef.reason).toEditReply()
        );
        return;
      }

      const removed = await this.autoRoleManager.removeReactionBinding(
        interaction.guild.id,
        parsedRef.messageId,
        emojiInput
      );
      if (!removed.ok) {
        await interaction.editReply(
          buildErrorContainer("Tepki Rolü Kaldırılamadı", removed.reason).toEditReply()
        );
        return;
      }

      const okContainer = new VedoContainerBuilder()
        .setAccentColor(VEDO_THEME_COLORS.white)
        .addTextDisplay(
          `### Tepki Rolü Kaldırıldı\n` +
          `› **Mesaj ID:** \`${parsedRef.messageId}\`\n` +
          `› **Kalan Eşleşme:** \`${removed.remainingCount}\``
        )
        .addSeparator(true, 1)
        .setFooter("Made by Noz");
      await interaction.editReply(okContainer.toEditReply());
      return;
    }

    if (sub === "tepki-liste") {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const listContainer = await this.autoRoleManager.getReactionListContainer(interaction.guild);
      await interaction.editReply(listContainer.toEditReply());
    }
  }

  public async handleServerLockCommand(
    interaction: ChatInputCommandInteraction,
    mode: "kapat" | "ac"
  ): Promise<void> {
    if (!interaction.guild) {
      return;
    }

    if (!this.isServerOrBotOwner(interaction.user.id, interaction.guild)) {
      await interaction.reply(
        this.getUnauthorizedContainer(
          "Bu komut yalnızca Bot Sahibi ve Sunucu Sahibi tarafından kullanılabilir."
        ).toEphemeralReply()
      );
      return;
    }

    if (this.lockdownManager.isProcessing(interaction.guild.id)) {
      const busyContainer = new VedoContainerBuilder()
        .setAccentColor(VEDO_THEME_COLORS.warning)
        .addTextDisplay(
          `### İşlem Zaten Devam Ediyor\n` +
          `› *Sunucu genelinde devam eden başka bir aç/kapat işlemi bulunmaktadır. Lütfen tamamlanmasını bekleyiniz.*`
        )
        .addSeparator(true, 1)
        .setFooter("Made by Noz");
      await interaction.reply(busyContainer.toEphemeralReply());
      return;
    }

    await interaction.deferReply();

    const isClose = mode === "kapat";
    const startContainer = new VedoContainerBuilder()
      .setAccentColor(isClose ? VEDO_THEME_COLORS.danger : VEDO_THEME_COLORS.success)
      .addTextDisplay(
        `### ${isClose ? "Sunucu Kapatılıyor..." : "Sunucu Açılıyor..."}\n` +
        `› *${
          isClose
            ? "Tüm odalar gizleniyor ve üye rolleri alınıyor, lütfen bekleyiniz."
            : "Odalar eski izinlerine açılıyor ve herkese @querencia rolü veriliyor, lütfen bekleyiniz."
        }*`
      )
      .addSeparator(true, 1)
      .setFooter("Made by Noz");

    await interaction.editReply(startContainer.toEditReply()).catch(() => {});

    let lastProgressUpdateAt = 0;
    const onProgress = async (progress: { phase: string; processed: number; total: number }) => {
      const now = Date.now();
      if (now - lastProgressUpdateAt < 2500 && progress.processed < progress.total) {
        return;
      }
      lastProgressUpdateAt = now;
      const progressContainer = new VedoContainerBuilder()
        .setAccentColor(isClose ? VEDO_THEME_COLORS.danger : VEDO_THEME_COLORS.success)
        .addTextDisplay(
          `### ${isClose ? "Sunucu Kapatma Sürüyor" : "Sunucu Açma Sürüyor"}\n` +
          `› **Aşama:** ${progress.phase}\n` +
          `› **İlerleme:** \`${progress.processed}/${progress.total}\``
        )
        .addSeparator(true, 1)
        .setFooter("Made by Noz");
      await interaction.editReply(progressContainer.toEditReply()).catch(() => {});
    };

    const result = isClose
      ? await this.lockdownManager.lockServer(interaction.guild, interaction.user.id, onProgress)
      : await this.lockdownManager.unlockServer(interaction.guild, interaction.user.id, onProgress);

    const resultContainer = await this.lockdownManager.buildResultContainer(
      interaction.guild,
      interaction.user.id,
      result
    );
    await interaction.editReply(resultContainer.toEditReply());
  }

  private registerEvents(): void {
    this.client.on(Events.Error, (error) => {
      console.error("[VedoGuard Gateway Error]", error);
    });

    this.client.on(Events.ShardDisconnect, (event, shardId) => {
      console.warn(`[VedoGuard Shard ${shardId} Baglanti Kesildi]`, event);
    });

    this.client.on(Events.ShardReconnecting, (shardId) => {
      console.log(`[VedoGuard Shard ${shardId} Yeniden Baglaniyor...]`);
    });

    this.client.on(Events.ShardResume, (shardId, replayedEvents) => {
      console.log(`[VedoGuard Shard ${shardId} Oturumu Surduruldu] ${replayedEvents} olay.`);
      this.client.user?.setPresence({
        status: this.config.botOfflineMode ? "invisible" : "online",
        activities: []
      });
    });

    this.client.once(Events.ClientReady, async () => {
      console.log(`[VedoGuard] ${this.client.user?.tag} aktif ve izlemede.`);

      await this.registerSlashCommands();
      await this.syncBotAvatar();
      await this.syncBotName();

      const targetGuild = this.client.guilds.cache.get(this.config.guildId);
      if (targetGuild) {
        this.criticalGuard.syncGuildSnapshot(targetGuild);
        await this.privateRoomManager.cleanupOrphanRooms(targetGuild).catch(() => {});
      }

      if (this.config.botOfflineMode) {
        this.client.user?.setPresence({ status: "invisible", activities: [] });
      } else {
        this.client.user?.setPresence({ status: "online", activities: [] });
        if (this.config.voiceChannelId) {
          await this.voiceManager.join(this.config.guildId, this.config.voiceChannelId);
        }
      }
    });

    this.client.on(Events.GuildMemberAdd, async (member) => {
      if (this.config.botOfflineMode) return;
      if (this.config.guildId && member.guild.id !== this.config.guildId) return;

      if (member.user?.bot) {
        const blocked = await this.criticalGuard.handleBotAdd(member);
        if (blocked) {
          return;
        }
      }

      const userTag = member.user?.tag || member.id;
      const accountCreatedMs = this.resolveMemberAccountCreatedMs(member);
      const accountCreated = Math.floor(accountCreatedMs / 1000);

      console.log(`[VedoGuard] Yeni üye katıldı: ${member.id} (${userTag}), Hedef Kanal: ${this.config.joinLeaveChannelId || "Tanımsız"}`);

      this.memberEvents.unshift({
        type: "giris",
        userId: member.id,
        userTag: userTag,
        timestamp: Date.now(),
        accountCreatedSec: accountCreated
      });
      if (this.memberEvents.length > 20) {
        this.memberEvents.pop();
      }

      if (this.config.unregisteredRoleId && !this.lockdownManager.isServerLocked(member.guild.id)) {
        await member.roles.add(this.config.unregisteredRoleId).catch(() => {});
      }

      if (this.config.joinLeaveChannelId) {
        await this.sendMemberMovementNotification(member, "giris");
      }
    });

    this.client.on(Events.GuildMemberRemove, async (member) => {
      if (this.config.botOfflineMode) return;
      if (this.config.guildId && member.guild.id !== this.config.guildId) return;

      const userTag = member.user?.tag || member.id;
      const accountCreatedMs = this.resolveMemberAccountCreatedMs(member);
      const accountCreated = Math.floor(accountCreatedMs / 1000);
      console.log(`[VedoGuard] Üye ayrıldı: ${member.id} (${userTag}), Hedef Kanal: ${this.config.joinLeaveChannelId || "Tanımsız"}`);

      this.memberEvents.unshift({
        type: "cikis",
        userId: member.id,
        userTag: userTag,
        timestamp: Date.now(),
        accountCreatedSec: accountCreated
      });
      if (this.memberEvents.length > 20) {
        this.memberEvents.pop();
      }

      if (this.config.joinLeaveChannelId) {
        await this.sendMemberMovementNotification(member, "cikis");
      }
    });

    this.client.on(Events.GuildBanAdd, async (ban) => {
      if (this.config.botOfflineMode) return;
      if (ban.guild.id !== this.config.guildId) return;
      await this.auditGuard.trackAndEnforce(
        ban.guild,
        "ban",
        this.config.limits.ban.limit,
        this.config.limits.ban.windowMs
      );
    });

    this.client.on(Events.GuildMemberUpdate, async (oldMember, newMember) => {
      if (this.config.botOfflineMode) return;
      if (newMember.guild.id !== this.config.guildId) return;
      if (oldMember.communicationDisabledUntilTimestamp !== newMember.communicationDisabledUntilTimestamp) {
        if (newMember.isCommunicationDisabled()) {
          await this.auditGuard.trackAndEnforce(
            newMember.guild,
            "timeout",
            this.config.limits.timeout.limit,
            this.config.limits.timeout.windowMs
          );
        }
      }
    });

    this.client.on(Events.ChannelDelete, async (channel) => {
      if (this.config.botOfflineMode) return;
      if (!channel.isDMBased() && channel.guild.id === this.config.guildId) {
        await this.auditGuard.trackAndEnforce(
          channel.guild,
          "channelDelete",
          this.config.limits.channelDelete.limit,
          this.config.limits.channelDelete.windowMs
        );
      }
    });

    this.client.on(Events.GuildRoleDelete, async (role) => {
      if (this.config.botOfflineMode) return;
      if (role.guild.id !== this.config.guildId) return;
      await this.auditGuard.trackAndEnforce(
        role.guild,
        "roleDelete",
        this.config.limits.roleDelete.limit,
        this.config.limits.roleDelete.windowMs
      );
    });

    this.client.on(Events.GuildUpdate, async (oldGuild, newGuild) => {
      if (this.config.botOfflineMode) return;
      if (this.config.guildId && newGuild.id !== this.config.guildId) return;
      await this.criticalGuard.handleGuildUpdate(oldGuild, newGuild);
    });

    this.client.on(Events.WebhooksUpdate, async (channel) => {
      if (this.config.botOfflineMode) return;
      if (!("guild" in channel) || !channel.guild) return;
      if (this.config.guildId && channel.guild.id !== this.config.guildId) return;
      await this.criticalGuard.handleWebhooksUpdate(channel);
    });

    this.client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
      if (this.config.botOfflineMode) return;
      const eventGuildId = newState.guild?.id || oldState.guild?.id;
      if (eventGuildId !== this.config.guildId) return;

      await this.privateRoomManager.handleVoiceStateUpdate(oldState, newState).catch((err) => {
        console.error("[VedoGuard PrivateRoom Error]", err);
      });

      if (!this.config.afkMuteEnabled) return;

      const targetAfkChannelId = this.config.afkChannelId || newState.guild.afkChannelId;
      if (!targetAfkChannelId) return;

      if (newState.channelId === targetAfkChannelId) {
        if (newState.member && !newState.serverMute) {
          try {
            await newState.member.voice.setMute(true, "VedoGuard AFK Odası Otomatik Susturma");
            if (this.config.logChannelId) {
              const logChannel = newState.guild.channels.cache.get(this.config.logChannelId);
              if (logChannel && "send" in logChannel) {
                const logCard = new VedoContainerBuilder()
                  .setAccentColor(VEDO_THEME_COLORS.obsidian)
                  .addTextDisplay(
                    `### AFK Otomatik Susturma Uygulandı\n` +
                    `› **Üye:** <@${newState.member.id}> (\`${newState.member.user.tag}\`)\n` +
                    `› **AFK Odası:** <#${targetAfkChannelId}>\n` +
                    `› **Zaman:** <t:${Math.floor(Date.now() / 1000)}:R>\n` +
                    `› *Kullanıcı AFK kanalına girdiği için mikrofonu sunucu genelinde susturuldu.*`
                  )
                  .addSeparator(true, 1)
                  .setFooter("Made by Noz");
                await (logChannel as TextChannel).send(logCard.toReply()).catch(() => {});
              }
            }
          } catch (err) {
            console.error("[VedoGuard AFK Mute Error]", err);
          }
        }
      } else if (oldState.channelId === targetAfkChannelId && newState.channelId !== null) {
        if (newState.member && newState.serverMute) {
          try {
            await newState.member.voice.setMute(false, "VedoGuard AFK Odasından Çıkış");
          } catch (err) {
            console.error("[VedoGuard AFK Unmute Error]", err);
          }
        }
      }
    });

    this.client.on(Events.MessageCreate, async (message) => {
      if (this.config.botOfflineMode) return;
      if (!message.guild || message.author.bot) return;

      if (message.content === "!limitler") {
        const limitsContainer = await this.getLimitsContainer(message.guild);
        await message.channel.send(limitsContainer.toReply());
        return;
      }

      if (message.content === "!yardım" || message.content === "!help") {
        const helpContainer = await this.getHelpContainer(message.guild);
        await message.channel.send(helpContainer.toReply());
        return;
      }

      await this.spamGuard.handleMessage(message);
    });

    this.client.on(Events.MessageReactionAdd, async (reaction, user) => {
      if (this.config.botOfflineMode) return;
      if (
        this.config.guildId &&
        reaction.message.guildId &&
        reaction.message.guildId !== this.config.guildId
      ) {
        return;
      }
      await this.autoRoleManager.handleMessageReactionAdd(reaction, user);
    });

    this.client.on(Events.MessageReactionRemove, async (reaction, user) => {
      if (this.config.botOfflineMode) return;
      if (
        this.config.guildId &&
        reaction.message.guildId &&
        reaction.message.guildId !== this.config.guildId
      ) {
        return;
      }
      await this.autoRoleManager.handleMessageReactionRemove(reaction, user);
    });

    this.client.on(Events.InteractionCreate, async (interaction) => {
      try {
        if (interaction.isChatInputCommand()) {
          await this.handleSlashCommand(interaction);
          return;
        }

        if (interaction.isButton()) {
          if (interaction.customId.startsWith("vedo_bot_")) {
            await this.handleBotPanelButton(interaction);
            return;
          }
          if (this.config.botOfflineMode) {
            await interaction.reply(this.getOfflineNoticeContainer().toEphemeralReply());
            return;
          }
          if (interaction.customId.startsWith("vedo_ticket_")) {
            await this.ticketManager.handleButtonInteraction(interaction);
            return;
          }
          if (interaction.customId.startsWith("vedo_voice_")) {
            await this.voiceManager.handleInteraction(interaction);
            return;
          }
          if (interaction.customId.startsWith("vedo_rolver_")) {
            await this.roleLimitManager.handleButtonInteraction(interaction);
            return;
          }
          if (interaction.customId.startsWith("vedo_room_")) {
            await this.privateRoomManager.handleButtonInteraction(interaction);
            return;
          }
          if (interaction.customId.startsWith("vedo_autorol_toggle_")) {
            await this.autoRoleManager.handleButtonInteraction(interaction);
            return;
          }
        }

        if (interaction.isStringSelectMenu()) {
          if (this.config.botOfflineMode) {
            await interaction.reply(this.getOfflineNoticeContainer().toEphemeralReply());
            return;
          }
          if (interaction.customId === "vedo_autorol_select") {
            await this.autoRoleManager.handleSelectMenuInteraction(interaction);
            return;
          }
        }

        if (interaction.isUserSelectMenu()) {
          if (this.config.botOfflineMode) {
            await interaction.reply(this.getOfflineNoticeContainer().toEphemeralReply());
            return;
          }
          if (interaction.customId.startsWith("vedo_room_user_")) {
            await this.privateRoomManager.handleUserSelectInteraction(interaction);
            return;
          }
        }

        if (interaction.isModalSubmit()) {
          if (this.config.botOfflineMode) {
            await interaction.reply(this.getOfflineNoticeContainer().toEphemeralReply());
            return;
          }
          if (interaction.customId === "vedo_ticket_modal_submit") {
            await this.ticketManager.handleModalSubmit(interaction);
            return;
          }
          if (interaction.customId.startsWith("vedo_rolver_limits_")) {
            await this.roleLimitManager.handleModalSubmit(interaction);
            return;
          }
          if (interaction.customId.startsWith("vedo_room_modal_")) {
            await this.privateRoomManager.handleModalSubmit(interaction);
            return;
          }
        }
      } catch (error: any) {
        console.error("[VedoGuard] Etkileşim hatası yakalandı:", error);
        if (interaction.isRepliable()) {
          const errContainer = new VedoContainerBuilder()
            .setAccentColor(VEDO_THEME_COLORS.danger)
            .addTextDisplay(
              `### İşlem Tamamlanamadı\n` +
              `› **Detay:** ${error?.message || "Beklenmeyen bir hata oluştu."}`
            )
            .setFooter("Made by Noz");
          try {
            if (interaction.deferred || interaction.replied) {
              await interaction.editReply(errContainer.toEditReply());
            } else {
              await interaction.reply(errContainer.toEphemeralReply());
            }
          } catch {}
        }
      }
    });
  }

  private resolveMemberAccountCreatedMs(member: GuildMember | PartialGuildMember): number {
    if (member.user?.createdTimestamp && !Number.isNaN(member.user.createdTimestamp)) {
      return member.user.createdTimestamp;
    }
    if (/^\d{15,22}$/.test(member.id)) {
      try {
        return Number((BigInt(member.id) >> 22n) + 1420070400000n);
      } catch {
        return Date.now();
      }
    }
    return Date.now();
  }

  private formatTurkishDate(ms: number, includeTime: boolean = false): string {
    const months = [
      "Ocak",
      "Şubat",
      "Mart",
      "Nisan",
      "Mayıs",
      "Haziran",
      "Temmuz",
      "Ağustos",
      "Eylül",
      "Ekim",
      "Kasım",
      "Aralık"
    ];
    const d = new Date(ms);
    const base = `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()}`;
    if (!includeTime) {
      return base;
    }
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `${base} • ${hh}:${mm}`;
  }

  private formatTurkishAccountAge(createdMs: number, nowMs: number): string {
    const totalDays = Math.max(0, Math.floor((nowMs - createdMs) / 86400000));
    if (totalDays < 1) {
      return "Bugün açıldı";
    }
    if (totalDays < 30) {
      return `${totalDays} gün önce`;
    }
    if (totalDays < 365) {
      const months = Math.floor(totalDays / 30);
      const remDays = totalDays % 30;
      return remDays > 0 ? `${months} ay ${remDays} gün önce` : `${months} ay önce`;
    }
    const years = Math.floor(totalDays / 365);
    const remMonths = Math.floor((totalDays % 365) / 30);
    return remMonths > 0 ? `${years} yıl ${remMonths} ay önce` : `${years} yıl önce`;
  }

  public async buildMemberMovementContainers(
    member: GuildMember | PartialGuildMember,
    mode: "giris" | "cikis"
  ): Promise<{ primary: VedoContainerBuilder; fallback: VedoContainerBuilder }> {
    const isJoin = mode === "giris";
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const createdMs = this.resolveMemberAccountCreatedMs(member);
    const createdSec = Math.floor(createdMs / 1000);
    const isNewAccount = nowMs - createdMs < 7 * 86400000;

    const userTag = member.user?.tag || member.user?.username || member.id;
    let displayName =
      member.nickname ||
      member.user?.globalName ||
      member.user?.username ||
      userTag;
    try {
      if (!member.nickname && member.displayName) {
        displayName = member.displayName;
      }
    } catch {}

    let avatarUrl = "https://cdn.discordapp.com/embed/avatars/0.png";
    try {
      if (typeof member.displayAvatarURL === "function") {
        avatarUrl = member.displayAvatarURL({ extension: "png", size: 256 });
      } else if (member.user && typeof member.user.displayAvatarURL === "function") {
        avatarUrl = member.user.displayAvatarURL({ extension: "png", size: 256 });
      }
    } catch {
      avatarUrl = "https://cdn.discordapp.com/embed/avatars/0.png";
    }

    const joinedMs = typeof member.joinedTimestamp === "number" ? member.joinedTimestamp : null;
    const memberCount = member.guild?.memberCount ?? 0;
    const statusBadge = isNewAccount ? "`Yeni Hesap (< 7 Gün) • Dikkat`" : "`Güvenilir Hesap`";

    const joinedLine =
      !isJoin && joinedMs
        ? `› **Sunucuya İlk Katılım:** <t:${Math.floor(joinedMs / 1000)}:D> (<t:${Math.floor(joinedMs / 1000)}:R>)\n`
        : "";

    const summaryText = isJoin
      ? `### Yeni Üye Katıldı\n` +
        `› **Kullanıcı:** <@${member.id}> (\`${userTag}\` • ID: \`${member.id}\`)\n` +
        `› **Hesap Oluşturma:** <t:${createdSec}:D> (<t:${createdSec}:R>)\n` +
        `› **Hesap Durumu:** ${statusBadge}\n` +
        `› **Katılım Zamanı:** <t:${nowSec}:R>  •  **Toplam Üye:** \`${memberCount}\``
      : `### Bir Üye Ayrıldı\n` +
        `› **Kullanıcı:** <@${member.id}> (\`${userTag}\` • ID: \`${member.id}\`)\n` +
        `› **Hesap Oluşturma:** <t:${createdSec}:D> (<t:${createdSec}:R>)\n` +
        `› **Hesap Durumu:** ${statusBadge}\n` +
        joinedLine +
        `› **Ayrılma Zamanı:** <t:${nowSec}:R>  •  **Kalan Üye:** \`${memberCount}\``;

    const accentColor = isJoin ? VEDO_THEME_COLORS.white : VEDO_THEME_COLORS.silver;

    const fallback = new VedoContainerBuilder()
      .setAccentColor(accentColor)
      .addThumbnailSection(summaryText, avatarUrl, displayName)
      .addSeparator(true, 1)
      .setFooter("Made by Noz");

    let cardBuffer: Buffer | null = null;
    try {
      cardBuffer = await VedoThemeCard.generateMemberCard({
        mode,
        displayName,
        userTag,
        userId: member.id,
        avatarUrl,
        accountCreatedDateText: this.formatTurkishDate(createdMs, false),
        accountAgeText: this.formatTurkishAccountAge(createdMs, nowMs),
        isNewAccount,
        memberCount,
        eventTimeText: this.formatTurkishDate(nowMs, true),
        joinedServerDateText: joinedMs ? this.formatTurkishDate(joinedMs, false) : undefined,
        watermark: "QUERENCIA"
      });
    } catch {
      cardBuffer = null;
    }

    if (!cardBuffer) {
      return { primary: fallback, fallback };
    }

    const fileName = isJoin ? "vedo-uye-giris.png" : "vedo-uye-cikis.png";
    const primary = new VedoContainerBuilder()
      .setAccentColor(accentColor)
      .setImageBuffer(cardBuffer, fileName)
      .addThumbnailSection(summaryText, avatarUrl, displayName)
      .addSeparator(true, 1)
      .setFooter("Made by Noz");

    return { primary, fallback };
  }

  public async sendMemberMovementNotification(
    member: GuildMember | PartialGuildMember,
    mode: "giris" | "cikis"
  ): Promise<void> {
    const channel = await this.resolveJoinLeaveChannel(member.guild);
    if (!channel) {
      return;
    }

    const { primary, fallback } = await this.buildMemberMovementContainers(member, mode);

    let canAttachFiles = true;
    const me = member.guild.members?.me;
    if (me && typeof channel.permissionsFor === "function") {
      const perms = channel.permissionsFor(me);
      if (perms && !perms.has(PermissionsBitField.Flags.AttachFiles)) {
        canAttachFiles = false;
      }
    }

    if (!canAttachFiles) {
      await channel.send(fallback.toReply()).catch((err) => {
        console.error("[VedoGuard] Giriş-çıkış bildirimi gönderilemedi:", err?.code || "", err?.message || err);
      });
      return;
    }

    try {
      await channel.send(primary.toReply());
    } catch {
      await channel.send(fallback.toReply()).catch((err) => {
        console.error("[VedoGuard] Giriş-çıkış yedek bildirimi gönderilemedi:", err?.code || "", err?.message || err);
      });
    }
  }

  public async resolveJoinLeaveChannel(guild: Guild): Promise<TextChannel | null> {
    const channelId = this.config.joinLeaveChannelId;
    if (!channelId) {
      return null;
    }

    let channel: any = guild.channels.cache.get(channelId) || null;
    if (!channel) {
      channel = await guild.channels.fetch(channelId).catch(() => null);
    }
    if (!channel || !("send" in channel) || typeof channel.send !== "function") {
      console.warn(`[VedoGuard] Giriş-çıkış kanalı bulunamadı veya metin kanalı değil: ${channelId}`);
      return null;
    }

    let me = guild.members.me;
    if (!me && typeof guild.members.fetchMe === "function") {
      me = await guild.members.fetchMe().catch(() => null);
    }
    if (me && typeof channel.permissionsFor === "function") {
      const perms = channel.permissionsFor(me);
      if (
        !perms ||
        !perms.has(PermissionsBitField.Flags.ViewChannel) ||
        !perms.has(PermissionsBitField.Flags.SendMessages)
      ) {
        console.warn(`[VedoGuard] Giriş-çıkış kanalında görüntüleme/mesaj gönderme yetkisi yok: ${channelId}`);
        return null;
      }
    }

    return channel as TextChannel;
  }

  public async loadPersistedSettings(): Promise<void> {
    const settings = await VedoDatabase.getGuildSettings(this.config.guildId);
    if (settings && settings.joinLeaveChannelId !== undefined) {
      this.config.joinLeaveChannelId = settings.joinLeaveChannelId || undefined;
      console.log(
        `[VedoGuard] Giriş-çıkış kanalı MongoDB'den yüklendi: ${this.config.joinLeaveChannelId || "Kapalı"}`
      );
    }
    if (settings?.roleLimits && typeof settings.roleLimits === "object") {
      this.config.roleLimits = {
        ...(this.config.roleLimits || {}),
        ...settings.roleLimits
      };
      this.auditGuard.loadRoleLimits(this.config.roleLimits);
      console.log(
        `[VedoGuard] Role özel guard limitleri MongoDB'den yüklendi: ${Object.keys(this.config.roleLimits).length} rol`
      );
    }
    if (Array.isArray(settings?.whitelistedUsers)) {
      for (const oldUserId of this.config.whitelistedUsers) {
        this.auditGuard.removeWhitelistedUser(oldUserId);
        this.spamGuard.removeWhitelistedUser(oldUserId);
      }
      this.config.whitelistedUsers = [...settings.whitelistedUsers];
      for (const userId of this.config.whitelistedUsers) {
        this.auditGuard.addWhitelistedUser(userId);
        this.spamGuard.addWhitelistedUser(userId);
      }
    }
    if (Array.isArray(settings?.whitelistedRoles)) {
      for (const oldRoleId of this.config.whitelistedRoles) {
        this.auditGuard.removeWhitelistedRole(oldRoleId);
        this.spamGuard.removeWhitelistedRole(oldRoleId);
      }
      this.config.whitelistedRoles = [...settings.whitelistedRoles];
      for (const roleId of this.config.whitelistedRoles) {
        this.auditGuard.addWhitelistedRole(roleId);
        this.spamGuard.addWhitelistedRole(roleId);
      }
    }
    const lockdownState =
      settings?.lockdownState !== undefined
        ? settings.lockdownState
        : await VedoDatabase.getLockdownState(this.config.guildId);
    this.lockdownManager.loadState(this.config.guildId, lockdownState);
    if (lockdownState?.isLocked) {
      console.log("[VedoGuard] Sunucu kilitli (/kapat) durumu veritabanından yüklendi.");
    }
    const privateRoomSettings =
      settings?.privateRoomSettings !== undefined
        ? settings.privateRoomSettings
        : await VedoDatabase.getPrivateRoomSettings(this.config.guildId);
    this.privateRoomManager.loadSettings(this.config.guildId, privateRoomSettings);

    const autoRoleSettings =
      settings?.autoRoleSettings !== undefined
        ? settings.autoRoleSettings
        : await VedoDatabase.getAutoRoleSettings(this.config.guildId);
    this.autoRoleManager.loadSettings(this.config.guildId, autoRoleSettings);
  }

  public async start(token: string, mongoUri: string): Promise<void> {
    this.token = token;
    await VedoDatabase.connect(mongoUri);
    await this.loadPersistedSettings();
    await this.client.login(token);
  }
}
