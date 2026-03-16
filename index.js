// server.js
const express = require('express');
const fileUpload = require('express-fileupload');
const { MongoClient, ObjectId } = require('mongodb');
const Jimp = require('jimp');
const ffmpeg = require('fluent-ffmpeg');
const path = require('path');
const fs = require('fs').promises;
const compression = require('compression');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const cron = require('node-cron');

const app = express();
const PORT = process.env.PORT || 5000;

// Configuration MongoDB
const MONGO_URI = process.env.MONGO_URI || '';
const DB_NAME = 'hana_shortv2';
let db, usersCollection, filesCollection;

// Limites de stockage
const MAX_STORAGE_PER_USER = 1024 * 1024 * 1024; // 1GB
const MAX_VIDEO_SIZE = 3 * 1024 * 1024 * 1024; // 3GB
const LARGE_VIDEO_RETENTION = 2 * 60 * 60 * 1000; // 2 heures
const MAX_RETENTION_DAYS = 30;

// Créer les dossiers nécessaires
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const COMPRESSED_DIR = path.join(__dirname, 'compressed');

async function initDirectories() {
  try {
    await fs.mkdir(UPLOAD_DIR, { recursive: true });
    await fs.mkdir(COMPRESSED_DIR, { recursive: true });
    console.log('✅ Dossiers créés');
  } catch (error) {
    console.error('Erreur création dossiers:', error);
  }
}

// Connexion MongoDB
async function connectDB() {
  try {
    const client = new MongoClient(MONGO_URI);
    await client.connect();
    db = client.db(DB_NAME);
    usersCollection = db.collection('users');
    filesCollection = db.collection('files');
    
    // Créer les index
    await usersCollection.createIndex({ ip: 1 });
    await filesCollection.createIndex({ userId: 1 });
    await filesCollection.createIndex({ expiresAt: 1 });
    await filesCollection.createIndex({ createdAt: 1 });
    
    console.log('✅ Connecté à MongoDB');
  } catch (error) {
    console.error('❌ Erreur MongoDB:', error);
    console.log('💡 Assurez-vous que MongoDB est démarré avec: mongod --dbpath ~/mongodb');
  }
}

// Middleware
app.use(helmet({
  contentSecurityPolicy: false
}));
app.use(compression());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static('public'));
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Rate limiting
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: 'Trop de requêtes, réessayez plus tard'
});
app.use(limiter);

// File upload configuration
app.use(fileUpload({
  limits: { fileSize: 3 * 1024 * 1024 * 1024 },
  useTempFiles: true,
  tempFileDir: path.join(__dirname, 'temp'),
  createParentPath: true
}));

// Middleware pour obtenir/créer l'utilisateur
async function getUserFromIP(req, res, next) {
  // Obtenir l'IP de différentes sources possibles
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() 
    || req.connection.remoteAddress 
    || req.socket.remoteAddress
    || '127.0.0.1';
  
  try {
    let user = await usersCollection.findOne({ ip });
    
    if (!user) {
      user = {
        ip,
        storageUsed: 0,
        createdAt: new Date(),
        lastActivity: new Date()
      };
      await usersCollection.insertOne(user);
    } else {
      await usersCollection.updateOne(
        { _id: user._id },
        { $set: { lastActivity: new Date() } }
      );
    }
    
    req.user = user;
    next();
  } catch (error) {
    console.error('Erreur getUserFromIP:', error);
    req.user = { _id: 'default', storageUsed: 0 };
    next();
  }
}

// Routes
app.get('/', getUserFromIP, async (req, res) => {
  try {
    const files = await filesCollection.find({ userId: req.user._id.toString() })
      .sort({ createdAt: -1 })
      .toArray();
    
    res.render('index', {
      storageUsed: req.user.storageUsed || 0,
      maxStorage: MAX_STORAGE_PER_USER,
      files: files || [],
      maxVideoSize: MAX_VIDEO_SIZE
    });
  } catch (error) {
    console.error('Erreur route index:', error);
    res.render('index', {
      storageUsed: 0,
      maxStorage: MAX_STORAGE_PER_USER,
      files: [],
      maxVideoSize: MAX_VIDEO_SIZE
    });
  }
});

// Compression d'image avec Jimp (compatible Termux)
app.post('/compress/image', getUserFromIP, async (req, res) => {
  try {
    if (!req.files || !req.files.image) {
      return res.status(400).json({ error: 'Aucune image fournie' });
    }

    const image = req.files.image;
    const quality = parseInt(req.body.quality) || 80;
    const retentionDays = Math.min(parseInt(req.body.retention) || 7, MAX_RETENTION_DAYS);
    
    // Vérifier le stockage disponible
    if (req.user.storageUsed >= MAX_STORAGE_PER_USER) {
      return res.status(403).json({ error: 'Limite de stockage atteinte (1GB)' });
    }

    const inputPath = image.tempFilePath;
    const outputFilename = `compressed_${Date.now()}_${image.name.replace(/\s+/g, '_')}`;
    const outputPath = path.join(COMPRESSED_DIR, outputFilename);

    // Compression avec Jimp
    const jimpImage = await Jimp.read(inputPath);
    
    // Redimensionner si trop grande (optionnel mais aide à compresser)
    const maxDimension = 4096;
    if (jimpImage.bitmap.width > maxDimension || jimpImage.bitmap.height > maxDimension) {
      jimpImage.scaleToFit(maxDimension, maxDimension);
    }
    
    // Forcer le format JPEG pour meilleure compression
    const outputPathJpg = outputPath.replace(/\.(png|webp|bmp|tiff)$/i, '.jpg');
    await jimpImage
      .quality(quality)
      .writeAsync(outputPathJpg);
    
    // Utiliser le fichier jpg comme sortie
    const finalOutput = outputPathJpg;

    const stats = await fs.stat(finalOutput);
    const originalSize = image.size;
    const compressedSize = stats.size;
    
    // Vérifier si la compression a fonctionné
    if (compressedSize >= originalSize) {
      // Si le fichier compressé est plus grand, on essaie une approche plus agressive
      await jimpImage
        .quality(Math.max(quality - 20, 50))
        .writeAsync(finalOutput);
      
      const newStats = await fs.stat(finalOutput);
      const newSize = newStats.size;
      
      // Si toujours pas mieux, garder l'original
      if (newSize >= originalSize) {
        await fs.copyFile(inputPath, finalOutput);
      }
    }

    // Enregistrer dans MongoDB
    const fileDoc = {
      userId: req.user._id.toString(),
      originalName: image.name,
      compressedName: path.basename(finalOutput),
      type: 'image',
      originalSize,
      compressedSize: (await fs.stat(finalOutput)).size,
      savings: ((1 - (await fs.stat(finalOutput)).size / originalSize) * 100).toFixed(2),
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + retentionDays * 24 * 60 * 60 * 1000)
    };

    await filesCollection.insertOne(fileDoc);
    await usersCollection.updateOne(
      { _id: req.user._id },
      { $inc: { storageUsed: fileDoc.compressedSize } }
    );

    // Nettoyer le fichier temporaire
    try {
      await fs.unlink(inputPath);
    } catch (e) {}

    res.json({
      success: true,
      originalSize,
      compressedSize: fileDoc.compressedSize,
      savings: fileDoc.savings,
      downloadUrl: `/download/${fileDoc._id}`
    });

  } catch (error) {
    console.error('Erreur compression image:', error);
    res.status(500).json({ error: 'Erreur lors de la compression: ' + error.message });
  }
});

// Compression vidéo
app.post('/compress/video', getUserFromIP, async (req, res) => {
  try {
    if (!req.files || !req.files.video) {
      return res.status(400).json({ error: 'Aucune vidéo fournie' });
    }

    const video = req.files.video;
    const quality = req.body.quality || 'medium';
    const retentionDays = Math.min(parseInt(req.body.retention) || 7, MAX_RETENTION_DAYS);
    
    // Vérifier la taille de la vidéo
    if (video.size > MAX_VIDEO_SIZE) {
      return res.status(403).json({ error: 'Vidéo trop volumineuse (max 3GB)' });
    }

    const isLargeVideo = video.size > MAX_STORAGE_PER_USER;
    
    // Vérifier le stockage pour petites vidéos
    if (!isLargeVideo && req.user.storageUsed >= MAX_STORAGE_PER_USER) {
      return res.status(403).json({ error: 'Limite de stockage atteinte' });
    }

    const inputPath = video.tempFilePath;
    const outputFilename = `compressed_${Date.now()}_${video.name.replace(/\.[^/.]+$/, '').replace(/\s+/g, '_')}.mp4`;
    const outputPath = path.join(COMPRESSED_DIR, outputFilename);

    // Configuration de compression selon qualité
    const presets = {
      low: { crf: 28, preset: 'ultrafast', bitrate: '500k' },
      medium: { crf: 23, preset: 'fast', bitrate: '1000k' },
      high: { crf: 18, preset: 'medium', bitrate: '2000k' }
    };

    const config = presets[quality] || presets.medium;

    // Compression avec FFmpeg (optimisé pour Termux)
    await new Promise((resolve, reject) => {
      ffmpeg(inputPath)
        .outputOptions([
          `-c:v libx264`,
          `-crf ${config.crf}`,
          `-preset ${config.preset}`,
          `-b:v ${config.bitrate}`,
          `-c:a aac`,
          `-b:a 96k`,
          `-movflags +faststart`
        ])
        .on('progress', (progress) => {
          if (progress.percent) {
            console.log(`Progression: ${progress.percent.toFixed(1)}%`);
          }
        })
        .on('end', resolve)
        .on('error', reject)
        .save(outputPath);
    });

    const stats = await fs.stat(outputPath);
    const compressedSize = stats.size;
    const originalSize = video.size;

    // Calculer expiration (2h pour grandes vidéos)
    const expiresAt = isLargeVideo 
      ? new Date(Date.now() + LARGE_VIDEO_RETENTION)
      : new Date(Date.now() + retentionDays * 24 * 60 * 60 * 1000);

    const fileDoc = {
      userId: req.user._id.toString(),
      originalName: video.name,
      compressedName: outputFilename,
      type: 'video',
      originalSize,
      compressedSize,
      savings: ((1 - compressedSize / originalSize) * 100).toFixed(2),
      isLargeVideo,
      createdAt: new Date(),
      expiresAt
    };

    await filesCollection.insertOne(fileDoc);
    
    // Incrémenter le stockage uniquement pour petites vidéos
    if (!isLargeVideo) {
      await usersCollection.updateOne(
        { _id: req.user._id },
        { $inc: { storageUsed: compressedSize } }
      );
    }

    try {
      await fs.unlink(inputPath);
    } catch (e) {}

    res.json({
      success: true,
      originalSize,
      compressedSize,
      savings: fileDoc.savings,
      expiresIn: isLargeVideo ? '2 heures' : `${retentionDays} jours`,
      downloadUrl: `/download/${fileDoc._id}`
    });

  } catch (error) {
    console.error('Erreur compression vidéo:', error);
    res.status(500).json({ error: 'Erreur lors de la compression: ' + error.message });
  }
});

// Compression GIF
app.post('/compress/gif', getUserFromIP, async (req, res) => {
  try {
    if (!req.files || !req.files.gif) {
      return res.status(400).json({ error: 'Aucun GIF fourni' });
    }

    const gif = req.files.gif;
    const quality = parseInt(req.body.quality) || 80;
    const retentionDays = Math.min(parseInt(req.body.retention) || 7, MAX_RETENTION_DAYS);
    
    if (req.user.storageUsed >= MAX_STORAGE_PER_USER) {
      return res.status(403).json({ error: 'Limite de stockage atteinte' });
    }

    const inputPath = gif.tempFilePath;
    const outputFilename = `compressed_${Date.now()}_${gif.name.replace(/\s+/g, '_')}`;
    const outputPath = path.join(COMPRESSED_DIR, outputFilename);

    // Conversion GIF optimisé avec FFmpeg
    const scale = quality >= 80 ? 1 : quality >= 50 ? 0.8 : 0.6;
    
    await new Promise((resolve, reject) => {
      ffmpeg(inputPath)
        .outputOptions([
          '-vf', `scale=iw*${scale}:ih*${scale}:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=128[p];[s1][p]paletteuse=dither=bayer:bayer_scale=5`,
          '-loop', '0',
          '-preset', 'fast'
        ])
        .on('end', resolve)
        .on('error', reject)
        .save(outputPath);
    });

    const stats = await fs.stat(outputPath);
    const compressedSize = stats.size;
    const originalSize = gif.size;

    const fileDoc = {
      userId: req.user._id.toString(),
      originalName: gif.name,
      compressedName: outputFilename,
      type: 'gif',
      originalSize,
      compressedSize,
      savings: ((1 - compressedSize / originalSize) * 100).toFixed(2),
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + retentionDays * 24 * 60 * 60 * 1000)
    };

    await filesCollection.insertOne(fileDoc);
    await usersCollection.updateOne(
      { _id: req.user._id },
      { $inc: { storageUsed: compressedSize } }
    );

    try {
      await fs.unlink(inputPath);
    } catch (e) {}

    res.json({
      success: true,
      originalSize,
      compressedSize,
      savings: fileDoc.savings,
      downloadUrl: `/download/${fileDoc._id}`
    });

  } catch (error) {
    console.error('Erreur compression GIF:', error);
    res.status(500).json({ error: 'Erreur lors de la compression: ' + error.message });
  }
});

// Téléchargement
app.get('/download/:id', async (req, res) => {
  try {
    const file = await filesCollection.findOne({ _id: new ObjectId(req.params.id) });
    
    if (!file) {
      return res.status(404).send('Fichier non trouvé');
    }

    const filePath = path.join(COMPRESSED_DIR, file.compressedName);
    res.download(filePath, file.originalName);

  } catch (error) {
    console.error('Erreur téléchargement:', error);
    res.status(500).send('Erreur lors du téléchargement');
  }
});

// Suppression de fichier
app.delete('/file/:id', getUserFromIP, async (req, res) => {
  try {
    const file = await filesCollection.findOne({ 
      _id: new ObjectId(req.params.id),
      userId: req.user._id.toString()
    });
    
    if (!file) {
      return res.status(404).json({ error: 'Fichier non trouvé' });
    }

    const filePath = path.join(COMPRESSED_DIR, file.compressedName);
    try {
      await fs.unlink(filePath);
    } catch (e) {}
    
    // Décrémenter le stockage utilisé
    if (!file.isLargeVideo) {
      await usersCollection.updateOne(
        { _id: req.user._id },
        { $inc: { storageUsed: -file.compressedSize } }
      );
    }

    await filesCollection.deleteOne({ _id: file._id });

    res.json({ success: true });

  } catch (error) {
    console.error('Erreur suppression:', error);
    res.status(500).json({ error: 'Erreur lors de la suppression' });
  }
});

// Nettoyage automatique des fichiers expirés (toutes les heures)
cron.schedule('0 * * * *', async () => {
  console.log('🧹 Nettoyage des fichiers expirés...');
  
  try {
    const expiredFiles = await filesCollection.find({
      expiresAt: { $lt: new Date() }
    }).toArray();

    for (const file of expiredFiles) {
      const filePath = path.join(COMPRESSED_DIR, file.compressedName);
      try {
        await fs.unlink(filePath);
      } catch (e) {}
      
      if (!file.isLargeVideo) {
        await usersCollection.updateOne(
          { _id: new ObjectId(file.userId) },
          { $inc: { storageUsed: -file.compressedSize } }
        );
      }

      await filesCollection.deleteOne({ _id: file._id });
    }

    console.log(`✅ ${expiredFiles.length} fichiers supprimés`);
  } catch (error) {
    console.error('Erreur nettoyage:', error);
  }
});

// Route de santé
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date() });
});

// Démarrage du serveur
async function start() {
  try {
    await initDirectories();
    await connectDB();
    
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`
╔═══════════════════════════════════════╗
║     🎨 Hana Short - Termux Ready     ║
╠═══════════════════════════════════════╣
║  Port: ${PORT}                          ║
║  Accès local: http://localhost:${PORT}  ║
║  Accès réseau: http://[VOTRE_IP]:${PORT}║
╚═══════════════════════════════════════╝
      `);
      console.log('💡 Astuce: Utilisez "ifconfig" pour trouver votre IP locale');
    });
  } catch (error) {
    console.error('❌ Erreur au démarrage:', error);
    process.exit(1);
  }
}

start();