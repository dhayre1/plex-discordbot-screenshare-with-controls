import Event from '../Structures/Event.js';
import Logger from '../Utilities/Logger.js';
import { EmbedBuilder } from 'discord.js';
import { getWSClientForGuild, getPlexConfigForGuild } from '../Utilities/VMRouter.js';
import { createPlexAPI } from '../Utilities/PlexAPI.js';

const logger = new Logger('InteractionEvent');

/**
 * Resolve guild-specific VM resources and attach them to the interaction so
 * commands can use interaction.wsClient and interaction.plexApi directly.
 */
async function resolveGuildVM(interaction) {
	const guildId = interaction.guildId;
	if (!guildId) return;

	try {
		const wsClient = await getWSClientForGuild(guildId);
		const cfg = getPlexConfigForGuild(guildId);
		interaction.wsClient = wsClient;
		interaction.plexApi  = createPlexAPI({ ...cfg, wsClient });
	} catch (err) {
		logger.warn(`VM resolution failed for guild ${guildId}: ${err.message}`);
		// Leave interaction.wsClient / interaction.plexApi undefined;
		// commands handle the null case themselves.
	}
}

class InteractionCreateEvent extends Event {
	constructor() {
		super({
			event: 'interactionCreate',
			run: async (client, interaction) => {
				// Attach guild VM resources before handling any interaction
				await resolveGuildVM(interaction);

				// Handle slash commands
				if (interaction.isChatInputCommand()) {
					const command = client.commands.get(interaction.commandName);

					if (!command) {
						logger.warn(`Command not found: ${interaction.commandName}`);
						return interaction.reply({
							content: '❌ Command not found.',
							ephemeral: true,
						});
					}

					logger.log(`User ${interaction.user.tag} (${interaction.user.id}) is authorized (server member)`);

					try {
						logger.log(`Executing command: ${command.name} by ${interaction.user.tag}`);
						await command.run(client, interaction);
					} catch (error) {
						logger.error(`Error executing command ${command.name}: ${error.message}`);

						const errorMessage = {
							content: '❌ An error occurred while executing this command.',
							ephemeral: true,
						};

						if (interaction.replied) {
							return interaction.followUp(errorMessage);
						} else if (interaction.deferred) {
							return interaction.editReply(errorMessage);
						} else {
							return interaction.reply(errorMessage);
						}
					}
				}

				// Handle select menu interactions
				if (interaction.isStringSelectMenu()) {
					if (interaction.customId === 'suggest_select') {
						try {
							await interaction.deferReply({ ephemeral: false });

							const selectedIndex = parseInt(interaction.values[0].split('_')[1]);
							const results = global.suggestResults?.get(interaction.user.id);

							if (!results || !results[selectedIndex]) {
								return await interaction.editReply({
									content: '❌ Suggestion not found. Please try the command again.',
								});
							}

							const selected = results[selectedIndex];

							logger.log(`User selected: ${selected.plexTitle || selected.title}`);

							if (!selected.plexKey) {
								return await interaction.editReply({
									content: `⚠️ **${selected.title}** is not available in your Plex library. Please add it to watch it!`,
								});
							}

							if (!interaction.plexApi) {
								return await interaction.editReply({
									content: '❌ Plex VM not available for this server. Check your configuration.',
								});
							}

							// Queue the selected media
							await interaction.plexApi.playMedia(selected.plexKey);

							let responseText = `▶️ Queued **${selected.plexTitle}** for playback!`;

							// Try to send play and fullscreen commands
							try {
								const wsClient = interaction.wsClient;
								if (wsClient && wsClient.isReady()) {
									await wsClient.sendCommand({ action: 'play' });
									await wsClient.sendCommand({ action: 'fullscreen' });
									responseText += '\n\n✅ Playing in fullscreen via Firefox extension!';
								} else {
									responseText += '\n\n⚠️ Firefox extension not connected. Use `/resume` to start playback and press F for fullscreen.';
								}
							} catch (wsError) {
								logger.warn(`WebSocket command failed: ${wsError.message}`);
								responseText += '\n\n⚠️ Content queued but automatic playback unavailable.';
							}

							return await interaction.editReply({
								content: responseText,
								components: [],
							});
						} catch (error) {
							logger.error(`Error handling select menu: ${error.message}`);
							return await interaction.editReply({
								content: `❌ Error: ${error.message}`,
							});
						}
					}

					// ── /play select handler ─────────────────────────────────
					if (interaction.customId === 'play_select') {
						try {
							await interaction.deferReply({ ephemeral: false });

							const selectedIndex = parseInt(interaction.values[0].split('_')[1]);
							const results = global.playResults?.get(interaction.user.id);

							if (!results || !results[selectedIndex]) {
								return await interaction.editReply({
									content: '❌ Selection expired. Run `/play` again.',
								});
							}

							const selected = results[selectedIndex];
							const year = selected.year ? ` (${selected.year})` : '';
							logger.log(`Play selection: ${selected.title}${year}`);

							if (!interaction.plexApi) {
								return await interaction.editReply({
									content: '❌ Plex VM not available for this server.',
								});
							}

							// Start playback via Firefox extension
							const embed = new EmbedBuilder()
								.setColor(0xe5a00d)
								.setTitle(`🎬 Playing: ${selected.title}${year}`)
								.setTimestamp();

							await interaction.plexApi.playMedia(selected.key);

							// Wait for Plex page to load and video to start
							await new Promise((r) => setTimeout(r, 3000));

							try {
								const wsClient = interaction.wsClient;
								if (wsClient && wsClient.isReady()) {
									await wsClient.sendCommand({ action: 'fullscreen' });
									embed.setFooter({ text: '▶️ Playing in fullscreen' });
								} else {
									embed.setFooter({ text: '▶️ Playing — press F for fullscreen' });
								}
							} catch (wsError) {
								logger.warn(`Fullscreen command failed: ${wsError.message}`);
								embed.setFooter({ text: '▶️ Playing — press F for fullscreen' });
							}

							// Clean up stored results
							global.playResults.delete(interaction.user.id);

							return await interaction.editReply({
								embeds: [embed],
								components: [],
							});
						} catch (error) {
							logger.error(`Error handling play selection: ${error.message}`);
							return await interaction.editReply({
								content: `❌ Playback error: ${error.message}`,
							});
						}
					}
				}
			},
		});
	}
}

export default InteractionCreateEvent;
