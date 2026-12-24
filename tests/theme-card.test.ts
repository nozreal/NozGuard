import { MessageFlags } from "discord.js";
import { VedoThemeCard } from "../src/vedo/VedoThemeCard";
import { VedoContainerBuilder, VEDO_THEME_COLORS } from "../src/vedo/VedoContainerBuilder";

describe("VedoThemeCard Glassmorphism Canvas Unit Tests", () => {
  it("should generate a valid PNG buffer for a 3-column panel with Turkish characters", async () => {
    const buffer = await VedoThemeCard.generate({
      title: "ÖZEL MÜLAKAT SİSTEMİ",
      greeting: "Merhaba Querencia üyeleri,",
      subtitle: "Sunucumuza katılmak ve yetkili ekibimizle mülakat yapmak için başvurunuzu iletin.",
      columns: 3,
      items: [
        { icon: "user", title: "OOC İSİM", description: "Başvuruda gerçek isminizi belirtiniz." },
        { icon: "clock", title: "OOC YAŞ", description: "Yaş bilginizi eksiksiz doldurunuz." },
        { icon: "bell", title: "Prime Saatler", description: "20.00 - 12.00 arası aktiflik durumu." },
        { icon: "alert", title: "3 Strike Kuralı", description: "3 Strike atılma kuralı kabul onayı." },
        { icon: "target", title: "K/DA", description: "Oyun içi K/DA oranınızı paylaşınız." },
        { icon: "crown", title: "Rol Süreci", description: "Başlangıç ve onay sonrası rol aktarımı." }
      ]
    });

    expect(Buffer.isBuffer(buffer)).toBe(true);
    expect(buffer.length).toBeGreaterThan(10000);
    expect(buffer[0]).toBe(0x89);
    expect(buffer[1]).toBe(0x50);
    expect(buffer[2]).toBe(0x4e);
    expect(buffer[3]).toBe(0x47);
  });

  it("should generate a valid PNG buffer for a 2-column panel", async () => {
    const buffer = await VedoThemeCard.generate({
      title: "BOT KONTROL PANELİ",
      greeting: "Querencia Sistem Yönetimi,",
      subtitle: "Botun durumunu ve uyku modunu anlık olarak yönetin.",
      columns: 2,
      accentColor: "#EF4444",
      watermark: "QUERENCIA",
      items: [
        { icon: "power", title: "Çalışma Durumu", description: "Çevrimdışı (Uyku Modu)" },
        { icon: "shield", title: "Guard & Otomasyon", description: "Duraklatıldı" },
        { icon: "mic", title: "7/24 Ses Bağlantısı", description: "Uyku Modunda Kapalı" },
        { icon: "crown", title: "Yetkili Sahip", description: "791914260564672512" }
      ]
    });

    expect(Buffer.isBuffer(buffer)).toBe(true);
    expect(buffer.length).toBeGreaterThan(10000);
    expect(buffer[0]).toBe(0x89);
    expect(buffer[1]).toBe(0x50);
    expect(buffer[2]).toBe(0x4e);
    expect(buffer[3]).toBe(0x47);
  });

  it("should render compact black-and-white monochrome card without top banner and support UI V2 container", async () => {
    const buffer = await VedoThemeCard.generate({
      title: "TEST PANELİ",
      greeting: "Querencia Monokrom,",
      subtitle: "Banner olmadan kompakt siyah-beyaz tema doğrulama kartı.",
      columns: 2,
      accentColor: "#D4AF37",
      items: [
        { icon: "power", title: "Durum", description: "Aktif" },
        { icon: "shield", title: "Koruma", description: "Siyah-Beyaz Tema", accent: "#EF4444" }
      ]
    });

    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);

    expect(width).toBe(920);
    expect(height).toBeLessThan(460);

    const container = new VedoContainerBuilder()
      .setAccentColor(VEDO_THEME_COLORS.white)
      .setImageBuffer(buffer, "vedo-mono-test.png")
      .addTextDisplay("› **Tema:** `Siyah-Beyaz`")
      .addSeparator(true, 1)
      .setFooter("Made by Noz");

    const reply = container.toReply();
    expect(reply.flags).toContain(MessageFlags.IsComponentsV2);
    expect((reply as any).embeds).toBeUndefined();
    expect((reply.components[0].toJSON() as any).accent_color).toBe(0xffffff);
  });
});
