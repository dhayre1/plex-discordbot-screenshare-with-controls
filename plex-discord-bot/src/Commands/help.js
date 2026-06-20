import Command from '../Structures/Command.js';
import { EmbedBuilder } from 'discord.js';

/**
 * Help Command - Shows available media Discord bot commands
 */
class HelpCommand extends Command {
	constructor() {
		super({
			name: 'help',
			description: 'Show all available media Discord bot commands',
			type: 'SLASH',
			run: async (client, interaction) => {
				const backend = interaction.backend || 'plex';
				const label   = backend === 'jellyfin' ? 'Jellyfin' : 'Plex';

				const embed = new EmbedBuilder()
					.setColor(0x51267)
					.setTitle(`🎬 ${label} Discord Bot - Command Help`)
					.setDescription(
						`A Discord bot for searching and queueing movies from your ${label} Media Server. ` +
						'The backend (Plex or Jellyfin) is selected per-guild via the `MEDIA_BACKEND` env var or `GUILD_VM_CONFIG`.'
					)
					.addFields(
						{
							name: '🔍 Search & Queue',
							value:
								'`/play <query>`\n' +
								`Search for a movie and play it on your ${label} player\n` +
								'Use `/play query:Title limit:10` to see more results\n\n' +
								'`/start`\n' +
								'Create a new shuffled playlist queue from your library',
							inline: false,
						},
						{
							name: '⏯️ Playback Control',
							value:
								'`/pause`, `/resume`, `/skip`, `/previous`\n' +
								'Control playback through the Firefox extension WebSocket bridge.',
							inline: false,
						},
						{
							name: '📊 Status & Info',
							value:
								'`/status`\n' +
								'Check the active backend, server connection, and WS status.\n\n' +
								'`/remindme <time> <reason>`\n' +
								'Set a reminder (e.g., `/remindme time:30m reason:Watch movie`).',
							inline: false,
						},
						{
							name: '📌 How to Use This Bot',
							value:
								'1. Use `/play` to search\n' +
								'2. Pick a result from the dropdown\n' +
								`3. The bot tells the Firefox extension to open it in ${label}\n` +
								'4. Use `/pause` etc. or the Firefox keyboard shortcuts',
							inline: false,
						}
					)
					.setFooter({
						text: `${label} Discord Bot | Type /help to see this message again`,
					})
					.setTimestamp();

				return await interaction.reply({ embeds: [embed], ephemeral: true });
			},
		});
	}
}

export default HelpCommand;
