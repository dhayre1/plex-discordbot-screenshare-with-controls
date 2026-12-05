import axios from 'axios';
import { ApplicationCommandOptionType, EmbedBuilder } from 'discord.js';
import Command from '../Structures/Command.js';

const ALLOWED_EXTS = ['.mp4', '.webm', '.mkv', '.mov', '.m4v', '.avi', '.ogv', '.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac', '.opus'];

function getApiBase() {
  if (process.env.LOCAL_API_BASE_URL) return process.env.LOCAL_API_BASE_URL.replace(/\/+$/, '');
  if (process.env.PLEX_API_URL) return process.env.PLEX_API_URL.replace(/\/+$/, '');
  return 'http://127.0.0.1:8080';
}

function getHeaders() {
  const h = { 'Content-Type': 'application/json' };
  if (process.env.LOCAL_UPLOAD_SECRET) h['X-Upload-Secret'] = process.env.LOCAL_UPLOAD_SECRET;
  return h;
}

export default class UploadCommand extends Command {
  constructor(client) {
    super(client, {
      name: 'upload',
      description: 'Upload a local video/audio file from your device and play it in VC',
      type: 'SLASH',
      slashCommandOptions: [
        { name: 'file', description: 'Attach a video/audio file (leave empty for web upload link)', type: ApplicationCommandOptionType.Attachment, required: false },
        { name: 'autoplay', description: 'Play in VC immediately (default: true)', type: ApplicationCommandOptionType.Boolean, required: false },
      ],
    });
  }

  async run(interaction) {
    const attachment = interaction.options.getAttachment('file');
    const autoplay = interaction.options.getBoolean('autoplay') ?? true;
    const apiBase = getApiBase();

    if (!attachment) {
      const publicBase = (process.env.PUBLIC_UPLOAD_URL || apiBase).replace(/\/+$/, '');
      const sec = process.env.LOCAL_UPLOAD_SECRET?.trim();
      const url = sec ? `${publicBase}/local/upload-ui?token=${encodeURIComponent(sec)}` : `${publicBase}/local/upload-ui`;
      const embed = new EmbedBuilder().setColor(0x5865f2).setTitle('Upload Large Local Files')
        .setDescription(`Open the web uploader on your phone or PC:\n**[Open Local Media Uploader](${url})**\n\nOr run \`/upload file:<attachment>\` directly in Discord.`);
      return interaction.reply({ embeds: [embed], ephemeral: true });
    }

    if (!ALLOWED_EXTS.some((ext) => (attachment.name || '').toLowerCase().endsWith(ext))) {
      return interaction.reply({ content: `Unsupported file type: **${attachment.name}**`, ephemeral: true });
    }

    await interaction.deferReply();
    try {
      const { data } = await axios.post(`${apiBase}/local/upload`, { url: attachment.url, filename: attachment.name, autoplay }, { headers: getHeaders(), timeout: 180000 });
      const embed = new EmbedBuilder().setColor(0x57f287).setTitle(autoplay ? 'Uploaded & Playing in VC' : 'File Uploaded')
        .addFields(
          { name: 'File', value: data.filename || attachment.name, inline: true },
          { name: 'Size', value: `${data.size_mb ?? (attachment.size / 1048576).toFixed(2)} MB`, inline: true }
        );
      return interaction.editReply({ embeds: [embed] });
    } catch (err) {
      return interaction.editReply({ content: `Upload failed: ${err.response?.data?.error || err.message}` });
    }
  }
}
