import Command from '../Structures/Command.js';
import { EmbedBuilder } from 'discord.js';
import Logger from '../Utilities/Logger.js';

const logger = new Logger('ResumeCommand');

class ResumeCommand extends Command {
	constructor() {
		super({
			name: 'resume',
			description: '▶️ Resume media playback via Firefox extension',
			type: 'SLASH',
			run: async (_, interaction) => {
				try {
					await interaction.deferReply({ ephemeral: false });

					const wsClient = interaction.wsClient;

					if (!wsClient || !wsClient.isReady()) {
						return interaction.editReply({
							embeds: [
								new EmbedBuilder()
									.setColor(0xFF6B6B)
									.setTitle('❌ Connection Failed')
									.setDescription(
										'WebSocket connection not ready.\n\n' +
										'**Requirements:**\n' +
										'• Firefox with the media Discord Control extension installed\n' +
										'• Navigate to your media server\n' +
										'• Keep Firefox window open'
									)
									.setFooter({ text: 'WebSocket connection required' })
									.setTimestamp(),
							],
						});
					}

					// Send play command
					logger.log('Sending resume (play) command to Firefox');
					await wsClient.sendCommand({ action: 'play' });

					return interaction.editReply({
						embeds: [
							new EmbedBuilder()
								.setColor(0x00AA00)
								.setTitle('▶️ Playback Resumed')
								.setDescription('Media playback has been resumed via Discord')
								.setFooter({ text: 'Firefox extension control' })
								.setTimestamp(),
						],
					});
				} catch (error) {
					logger.error(`Command failed: ${error.message}`);
					try {
						return interaction.editReply({
							embeds: [
								new EmbedBuilder()
									.setColor(0xFF6B6B)
									.setTitle('❌ Command Failed')
									.setDescription(`**Error:** ${error.message}\n\n**Troubleshooting:**\nMake sure Firefox is open with your media player loaded`)
									.setTimestamp(),
							],
						});
					} catch (replyError) {
						logger.error(`Failed to send error reply: ${replyError.message}`);
					}
				}
			},
		});
	}
}

export default ResumeCommand;
