import Command from '../Structures/Command.js';
import Logger from '../Utilities/Logger.js';
import { EmbedBuilder } from 'discord.js';

const logger = new Logger('StartCommand');

class StartCommand extends Command {
	constructor() {
		super({
			name: 'start',
			description: 'Create a new shuffled playlist queue from your library',
			type: 'SLASH',
			run: async (client, interaction) => {
				try {
					await interaction.deferReply({ ephemeral: false });

					if (!interaction.mediaApi) {
						return interaction.editReply({
							content: '❌ Media VM not available for this server. Check your configuration.',
						});
					}

					const backendLabel = interaction.backend === 'jellyfin' ? 'Jellyfin' : 'Plex';
					logger.log(`Creating new ${backendLabel} play queue`);
					const queueId = await interaction.mediaApi.createPlayQueue();

					const embed = new EmbedBuilder()
						.setColor(0x51267)
						.setTitle('🎬 New Queue Created')
						.setDescription(`Successfully created a shuffled playlist queue`)
						.addFields(
							{
								name: 'Queue ID',
								value: String(queueId || 'n/a'),
								inline: true,
							},
							{
								name: 'Status',
								value: '✅ Ready to play',
								inline: true,
							},
							{
								name: '📌 Next Steps',
								value:
									`1. Go to your ${backendLabel} web player in Firefox\n` +
									'2. Refresh the page to load the new queue\n' +
									'3. Click play to start the shuffled playlist\n' +
									'4. Use Firefox controls to pause/seek',
								inline: false,
							}
						)
						.setFooter({ text: 'Tip: Use /play to search for specific movies' })
						.setTimestamp();

					return interaction.editReply({ embeds: [embed] });
				} catch (error) {
					logger.error(`Command failed: ${error.message}`);
					return interaction.editReply({
						content: `❌ Error: ${error.message}`,
					});
				}
			},
		});
	}
}

export default StartCommand;
