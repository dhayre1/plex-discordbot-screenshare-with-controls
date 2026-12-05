import axios from 'axios';
import { ActionRowBuilder, ApplicationCommandOptionType, ComponentType, EmbedBuilder, StringSelectMenuBuilder } from 'discord.js';
import Command from '../Structures/Command.js';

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

export default class LocalPlayCommand extends Command {
  constructor(client) {
    super(client, {
      name: 'localplay',
      description: 'List or play an already-uploaded local file in VC',
      type: 'SLASH',
      slashCommandOptions: [
        { name: 'filename', description: 'Optional exact filename to play', type: ApplicationCommandOptionType.String, required: false },
      ],
    });
  }

  async run(interaction) {
    const filename = interaction.options.getString('filename');
    const apiBase = getApiBase();
    const headers = getHeaders();
    await interaction.deferReply();

    if (filename) {
      try {
        await axios.post(`${apiBase}/local/play`, { filename }, { headers, timeout: 15000 });
        return interaction.editReply({ content: `Now playing **${filename}** in VC.` });
      } catch (err) {
        return interaction.editReply({ content: `Could not play **${filename}**: ${err.response?.data?.error || err.message}` });
      }
    }

    try {
      const { data } = await axios.get(`${apiBase}/local/list`, { headers, timeout: 15000 });
      const files = (data.files || []).slice(0, 25);
      if (!files.length) return interaction.editReply({ content: 'No local files uploaded yet. Use `/upload` first.' });

      const menu = new StringSelectMenuBuilder()
        .setCustomId(`localplay_${interaction.id}`)
        .setPlaceholder('Choose a local file to play in VC')
        .addOptions(files.map((f) => ({ label: f.name.slice(0, 100), description: `${f.size_mb} MB`, value: f.name.slice(0, 100) })));
      const msg = await interaction.editReply({
        embeds: [new EmbedBuilder().setColor(0x5865f2).setTitle('Uploaded Local Media').setDescription('Select a file to play in VC:')],
        components: [new ActionRowBuilder().addComponents(menu)],
      });

      const collector = msg.createMessageComponentCollector({ componentType: ComponentType.StringSelect, time: 60000, filter: (i) => i.user.id === interaction.user.id });
      collector.on('collect', async (i) => {
        const chosen = i.values[0];
        await i.deferUpdate();
        try {
          await axios.post(`${apiBase}/local/play`, { filename: chosen }, { headers, timeout: 15000 });
          await interaction.editReply({ content: `Now playing **${chosen}** in VC.`, embeds: [], components: [] });
        } catch (err) {
          await interaction.editReply({ content: `Failed: ${err.response?.data?.error || err.message}`, embeds: [], components: [] });
        }
        collector.stop();
      });
    } catch (err) {
      return interaction.editReply({ content: `Failed to fetch files: ${err.response?.data?.error || err.message}` });
    }
  }
}
