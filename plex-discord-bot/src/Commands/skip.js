import Command from '../Structures/Command.js';
import { EmbedBuilder } from 'discord.js';
import Logger from '../Utilities/Logger.js';

const logger = new Logger('SkipCommand');

class SkipCommand extends Command {
	constructor() {
		super({
			name: 'skip',
			description: '⏭️ Skip to next item via Firefox extension',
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

					// Send skip command
					logger.log('Sending skip command to Firefox');
					await wsClient.sendCommand({ action: 'next' });

					return interaction.editReply({
						embeds: [
							new EmbedBuilder()
								.setColor(0x00CCFF)
								.setTitle('⏭️ Skipped')
								.setDescription('Skipped to next item in your media queue via Discord')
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

export default SkipCommand;
