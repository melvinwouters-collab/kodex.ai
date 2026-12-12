const express = require('express');
const path = require('path');
const os = require('os');
const { Client, GatewayIntentBits, REST, Routes, EmbedBuilder } = require('discord.js');

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// --- Bot Status & Virtuele Scripts ---
let botClient = null;
let botStatus = 'OFFLINE'; // OFFLINE | STARTING | ONLINE | ERROR
let botStartedAt = null;
let botInfo = { tag: null, id: null, inviteUrl: null, guilds: 0 };
let logs = [];

const scripts = {
  'ping.js': {
    name: 'ping',
    description: 'Check de snelheid en ping van de bot',
    code: `async function execute(interaction, client) {
  await interaction.reply(\`Pong! Gateway ping is **\${client.ws.ping}ms**.\`);
}`
  },
  'serverinfo.js': {
    name: 'serverinfo',
    description: 'Toon info over deze Discord server',
    code: `async function execute(interaction) {
  const g = interaction.guild;
  await interaction.reply(\`**\${g.name}** heeft momenteel **\${g.memberCount}** leden.\`);
}`
  }
};

function addLog(level, message) {
  const time = new Date().toLocaleTimeString('nl-BE');
  logs.push({ time, level, message });
  if (logs.length > 150) logs.shift();
  console.log(`[${time}] [${level}] ${message}`);
}

// --- Slash Commands registreren bij Discord ---
async function syncSlashCommands(token, clientId) {
  const rest = new REST({ version: '10' }).setToken(token);
  const body = Object.values(scripts).map(cmd => ({
    name: cmd.name.toLowerCase().replace(/[^a-z0-9_-]/g, ''),
    description: (cmd.description || 'Gegenereerd door KODEX.AI').slice(0, 100)
  }));
  await rest.put(Routes.applicationCommands(clientId), { body });
  addLog('SUCCESS', `${body.length} slash command(s) gesynchroniseerd met Discord.`);
}

// --- API: Live RAM, CPU & Status ---
app.get('/api/stats', (req, res) => {
  const mem = process.memoryUsage();
  const ramMb = Math.round((mem.rss / 1024 / 1024) * 10) / 10;
  const totalRamMb = Math.round(os.totalmem() / 1024 / 1024);
  const cpuLoad = Math.min(100, Math.round(os.loadavg()[0] * 25));
  const uptimeSec = botStartedAt ? Math.floor((Date.now() - botStartedAt) / 1000) : 0;

  res.json({
    status: botStatus,
    ramMb,
    ramLimitMb: Math.min(512, totalRamMb),
    cpuPercent: cpuLoad,
    ping: botClient?.ws?.ping > 0 ? botClient.ws.ping : 0,
    uptimeSec,
    bot: botInfo,
    logs: logs.slice(-40)
  });
});

// --- API: Scripts bekijken & opslaan ---
app.get('/api/scripts', (req, res) => {
  res.json(scripts);
});

app.post('/api/scripts', async (req, res) => {
  const { filename, name, description, code } = req.body;
  if (!filename || !name || !code) return res.status(400).json({ error: 'Velden ontbreken' });
  const safeFile = filename.endsWith('.js') ? filename : `${filename}.js`;
  scripts[safeFile] = { name: name.toLowerCase(), description: description || 'Custom command', code };
  addLog('INFO', `Script opgeslagen: ${safeFile}`);

  if (botClient && botStatus === 'ONLINE' && botClient.token && botInfo.id) {
    try {
      await syncSlashCommands(botClient.token, botInfo.id);
    } catch (err) {
      addLog('ERROR', `Sync fout: ${err.message}`);
    }
  }
  res.json({ ok: true, scripts });
});

app.delete('/api/scripts/:filename', (req, res) => {
  delete scripts[req.params.filename];
  addLog('WARN', `Script verwijderd: ${req.params.filename}`);
  res.json({ ok: true, scripts });
});

// --- API: Bot Echt Starten in Discord ---
app.post('/api/bot/start', async (req, res) => {
  const { token } = req.body;
  if (!token) return res.status(400).json({ error: 'Vul eerst je Discord Bot Token in.' });

  if (botClient) {
    try { await botClient.destroy(); } catch (_) {}
  }

  botStatus = 'STARTING';
  addLog('INFO', 'Verbinding maken met Discord Gateway...');

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent
    ]
  });

  client.once('ready', async () => {
    botStatus = 'ONLINE';
    botStartedAt = Date.now();
    botInfo = {
      tag: client.user.tag,
      id: client.user.id,
      guilds: client.guilds.cache.size,
      inviteUrl: `https://discord.com/api/oauth2/authorize?client_id=${client.user.id}&permissions=8&scope=bot%20applications.commands`
    };
    addLog('SUCCESS', `Bot is LIVE als ${client.user.tag} in ${botInfo.guilds} server(s)!`);
    try {
      await syncSlashCommands(token, client.user.id);
    } catch (e) {
      addLog('ERROR', `Kon commands niet registreren: ${e.message}`);
    }
  });

  client.on('interactionCreate', async interaction => {
    if (!interaction.isChatInputCommand()) return;
    const entry = Object.values(scripts).find(s => s.name === interaction.commandName);
    if (!entry) return;

    addLog('CMD', `/${interaction.commandName} uitgevoerd door ${interaction.user.tag}`);
    try {
      const runner = new Function('EmbedBuilder', `${entry.code}; return execute;`)(EmbedBuilder);
      await runner(interaction, client);
    } catch (err) {
      addLog('ERROR', `Fout in /${interaction.commandName}: ${err.message}`);
      const msg = { content: `Er ging iets mis in dit script: \`${err.message}\``, ephemeral: true };
      if (interaction.replied || interaction.deferred) await interaction.followUp(msg);
      else await interaction.reply(msg);
    }
  });

  try {
    await client.login(token);
    botClient = client;
    res.json({ ok: true, status: botStatus });
  } catch (err) {
    botStatus = 'ERROR';
    addLog('ERROR', `Login mislukt: ${err.message}`);
    res.status(401).json({ error: 'Ongeldige Discord Token of intents uitgeschakeld.' });
  }
});

// --- API: Bot Stoppen ---
app.post('/api/bot/stop', async (req, res) => {
  if (botClient) {
    await botClient.destroy();
    botClient = null;
  }
  botStatus = 'OFFLINE';
  botStartedAt = null;
  addLog('WARN', 'Bot is gestopt.');
  res.json({ ok: true });
});

// --- API: AI Bot Architect (Schrijft & activeert script automatisch) ---
app.post('/api/ai-build', async (req, res) => {
  const { prompt, geminiKey } = req.body;
  if (!prompt) return res.status(400).json({ error: 'Geef een opdracht aan de AI.' });

  const apiKey = geminiKey || process.env.GEMINI_API_KEY;
  addLog('AI', `AI bouwt script voor: "${prompt}"`);

  let generated = null;

  if (apiKey) {
    try {
      const sys = `Je bent een Discord.js v14 expert. Geef ALLEEN geldige JSON terug zonder markdown-backticks met exact deze velden:
{"filename":"naam.js","name":"commandnaam","description":"korte nederlandse uitleg","code":"async function execute(interaction, client) { ... }"}
Gebruik alleen interaction.reply(...) en optioneel EmbedBuilder. commandnaam mag alleen kleine letters bevatten zonder spaties.`;

      const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: `${sys}\n\nOpdracht van gebruiker: ${prompt}` }] }]
        })
      });
      const data = await resp.json();
      const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const clean = raw.replace(/```json|```/g, '').trim();
      generated = JSON.parse(clean);
    } catch (e) {
      addLog('WARN', `Gemini API fout (${e.message}), schakel over op slimme template.`);
    }
  }

  // Fallback als er nog geen Gemini API key is ingevuld
  if (!generated) {
    const slug = prompt.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || 'custom';
    generated = {
      filename: `${slug}.js`,
      name: slug,
      description: `AI commando: ${prompt.slice(0, 60)}`,
      code: `async function execute(interaction, client) {
  const embed = new EmbedBuilder()
    .setColor(0x6366f1)
    .setTitle('KODEX.AI — /${slug}')
    .setDescription('Uitgevoerd voor opdracht: ${prompt.replace(/'/g, '')}')
    .setTimestamp();
  await interaction.reply({ embeds: [embed] });
}`
    };
  }

  scripts[generated.filename] = {
    name: generated.name.toLowerCase().replace(/[^a-z0-9_-]/g, ''),
    description: generated.description,
    code: generated.code
  };

  if (botClient && botStatus === 'ONLINE' && botClient.token && botInfo.id) {
    try {
      await syncSlashCommands(botClient.token, botInfo.id);
    } catch (e) {
      addLog('ERROR', `Auto-sync fout: ${e.message}`);
    }
  }

  addLog('SUCCESS', `AI heeft /${generated.name} (${generated.filename}) gemaakt en live gezet!`);
  res.json({ ok: true, generated, scripts });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => addLog('SUCCESS', `KODEX.AI Panel draait op http://localhost:${PORT}`));
