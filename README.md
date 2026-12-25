# Aether Launcher

Minecraft Java Edition için geliştirilen Aether Launcher; oyun profillerini yönetmeyi, Modrinth içeriklerini kurmayı ve önceden hazırlanmış oyun dosyalarını çevrimdışı başlatmayı tek uygulamada sunar.

## Özellikler

- Vanilla, Fabric ve Forge profilleriyle oyun başlatma
- Birbirinden ayrı Minecraft instance'ları oluşturma ve yönetme
- Microsoft hesabı veya çevrimdışı yerel oyuncu profiliyle oynama
- Modrinth üzerinden mod, kaynak paketi, modpack ve shader arama
- Dört Modrinth kategorisinde sayfalar arasında gezinme
- Mod, kaynak paketi, modpack ve shader içeriklerini aktif instance'a kurma
- Instance ve oyuncu profiline özel skin ve cape ayarları
- Yeni sürümleri uygulama içinden denetleme ve güncelleme
- Zümrüt, mavi, mor ve kırmızı tema seçenekleri ile özel Aether simgesi
- Minecraft sürümüne uygun Java'yı seçme ve eksik Java çalışma ortamını otomatik kurma

## Çevrimdışı kullanım

Oyun ekranında **Çevrimdışı Oturum** seçeneğini açıp geçerli bir oyuncu adı gir. Minecraft ve seçilen modloader için gerekli oyun dosyaları daha önce ilgili instance'a indirilmiş olmalıdır. İlk oyun veya modloader kurulumu internet bağlantısı gerektirir. Daha önce kurulmuş Fabric ve Forge profilleri çevrimdışıyken yeniden kullanılabilir.

Launcher, seçilen Minecraft sürümüne uygun Java'yı bulur. Uygun Java bilgisayarda yoksa Windows'ta çalışma ortamını otomatik indirip kurar; ilk kurulum için internet gerekir.

## İndirme

Windows x64 kurulum dosyasını [GitHub Releases](https://github.com/Elonova13/Aether-Launcher/releases) sayfasından indirebilirsin. Güncelleme denetiminin çalışması için ilgili sürümün installer dosyasıyla birlikte `latest.yml` dosyası da sürüm varlıklarına eklenmelidir.

## Geliştirme

Node.js ve npm kurulu bir Windows bilgisayarda:

```powershell
npm install
npm start
```

Windows x64 installer'ı oluşturmak için:

```powershell
npm run dist
```

Paketleme ayarları `package.json` dosyasındaki `build` bölümünde bulunur.

## Modpack ve shader notları

Modrinth modpack'leri `.mrpack` manifestleri üzerinden kurulur. Fabric modpack'lerinde manifestte belirtilen Minecraft ve Fabric sürümü kullanılır. Forge modpack'ini başlatmak için launcher'da Forge installer dosyasını da seçmek gerekir. Shader paketleri aktif instance'ın `shaderpacks` klasörüne kurulur; shader'ları oyunda çalıştırmak için uyumlu bir shader modloader/modu gerekebilir.
