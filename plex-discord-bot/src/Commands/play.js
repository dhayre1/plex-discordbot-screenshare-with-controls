import Command from '../Structures/Command.js';
import Logger from '../Utilities/Logger.js';
import {
	EmbedBuilder,
	ActionRowBuilder,
	StringSelectMenuBuilder,
} from 'discord.js';

const logger = new Logger('PlayCommand');

// ── Fuzzy scoring ────────────────────────────────────────────────────────────
// Trigram-based similarity (0-1). No external deps.
function trigrams(s) {
	const t = new Set();
	const lc = s.toLowerCase();
	for (let i = 0; i <= lc.length - 3; i++) t.add(lc.slice(i, i + 3));
	return t;
}

function fuzzyScore(query, target) {
	const q = query.toLowerCase();
	const t = target.toLowerCase();
	// Exact substring → highest score
	if (t.includes(q)) return 1;
	if (q.length < 3) {
		// For very short queries fall back to starts-with / includes
		return t.startsWith(q) ? 0.9 : t.includes(q) ? 0.7 : 0;
	}
	const qTri = trigrams(q);
	const tTri = trigrams(t);
	if (qTri.size === 0) return 0;
	let matches = 0;
	for (const tri of qTri) if (tTri.has(tri)) matches++;
	return matches / qTri.size;
}

// ── Shared results store (read by interactionCreate.js → play_select) ────────
if (!global.playResults) global.playResults = new Map();

class PlayCommand extends Command {
	constructor() {
		super({
			name: 'play',
			description: '🎬 Search your media library and choose what to play',
			type: 'SLASH',
			slashCommandOptions: [
				{
					name: 'query',
					description: 'Movie or show title to search for',
					type: 3, // STRING
					required: true,
				},
				{
					name: 'limit',
					description: 'Max results to show (1-25, default 10)',
					type: 4, // INTEGER
					required: false,
				},
			],
			run: async (_, interaction) => {
				try {
					await interaction.deferReply({ ephemeral: false });

					const query = interaction.options.getString('query');
					const limit = Math.min(
						Math.max(interaction.options.getInteger('limit') || 10, 1),
						25
					);

					if (!interaction.mediaApi) {
						return interaction.editReply({
							content:
								'❌ Media VM not available for this server. Check your configuration.',
						});
					}

					const backendLabel = interaction.backend === 'jellyfin' ? 'Jellyfin' : 'Plex';

					logger.log(`Searching ${backendLabel} for: "${query}"`);
					await interaction.editReply({
						content: `🔍 Searching ${backendLabel} for "${query}"…`,
					});

					const searchResults = await interaction.mediaApi.search(query);
					const allItems = searchResults?.Metadata || [];

					if (allItems.length === 0) {
						return interaction.editReply({
							content: `❌ No results found for "${query}".`,
						});
					}

					// ── Filter & fuzzy-rank ──────────────────────────────────
					const videoTypes = new Set(['movie', 'show', 'episode']);
					const scored = allItems
						.filter((item) => videoTypes.has(item.type))
						.map((item) => ({
							...item,
							_score: fuzzyScore(query, item.title),
						}))
						.sort((a, b) => b._score - a._score)
						.slice(0, limit);

					if (scored.length === 0) {
						return interaction.editReply({
							content: `❌ No video results for "${query}". Try a different search term.`,
						});
					}

					// ── Single result → play immediately ─────────────────────
					if (scored.length === 1) {
						return this._playImmediately(
							interaction,
							scored[0],
							query
						);
					}

					// ── Build select menu ────────────────────────────────────
					const options = scored.map((item, i) => {
						const year = item.year ? ` (${item.year})` : '';
						const typeLabel =
							item.type === 'show'
								? '📺 '
								: item.type === 'episode'
									? '📺 '
									: '🎬 ';
						const label = `${typeLabel}${item.title}${year}`.slice(
							0,
							100
						);
						const desc = item.summary
							? item.summary.slice(0, 100)
							: item.type;
						return {
							label,
							description: desc,
							value: `play_${i}`,
						};
					});

					const selectMenu = new StringSelectMenuBuilder()
						.setCustomId('play_select')
						.setPlaceholder('Pick a title to play…')
						.addOptions(options);

					const row = new ActionRowBuilder().addComponents(selectMenu);

					// ── Store results for the select handler ─────────────────
					global.playResults.set(
						interaction.user.id,
						scored.map((item) => ({
							key: item.key,
							title: item.title,
							year: item.year,
							type: item.type,
							thumb: item.thumb,
						}))
					);

					// ── Build embed ──────────────────────────────────────────
					const embed = new EmbedBuilder()
						.setColor(0xe5a00d)
						.setTitle(`🎬 Results for "${query}"`)
						.setDescription(
							`Found ${scored.length} result${scored.length > 1 ? 's' : ''}. Pick one from the dropdown below.`
						)
						.setTimestamp();

					scored.forEach((item, i) => {
						const year = item.year ? ` (${item.year})` : '';
						const typeEmoji =
							item.type === 'show' || item.type === 'episode'
								? '📺'
								: '🎬';
						embed.addFields({
							name: `${i + 1}. ${typeEmoji} ${item.title}${year}`,
							value: item.summary
								? item.summary.slice(0, 120) + '…'
								: '_No description_',
							inline: false,
						});
					});

					return interaction.editReply({
						content: '',
						embeds: [embed],
						components: [row],
					});
				} catch (error) {
					logger.error(`Command failed: ${error.message}`);
					return interaction.editReply({
						content: `❌ Error: ${error.message}`,
					});
				}
			},
		});
	}

	/**
	 * Play a single result immediately (skip the select menu).
	 */
	async _playImmediately(interaction, item, query) {
		const year = item.year ? ` (${item.year})` : '';
		logger.log(`Single result — playing immediately: ${item.title}`);

		const embed = new EmbedBuilder()
			.setColor(0xe5a00d)
			.setTitle(`🎬 Playing: ${item.title}${year}`)
			.setDescription(
				item.summary ? item.summary.slice(0, 200) : '_No description_'
			)
			.setTimestamp();

		try {
			await interaction.mediaApi.playMedia(item.key);

			// Wait for the Plex page to load + video to start
			await new Promise((r) => setTimeout(r, 3000));

			const wsClient = interaction.wsClient;
			if (wsClient && wsClient.isReady()) {
				await wsClient.sendCommand({ action: 'fullscreen' });
				embed.setFooter({ text: '▶️ Playing in fullscreen' });
			} else {
				embed.setFooter({
					text: '▶️ Playing — press F for fullscreen',
				});
			}
		} catch (err) {
			logger.error(`Playback failed: ${err.message}`);
			embed.setFooter({ text: `⚠️ Playback error: ${err.message}` });
		}

		return interaction.editReply({ content: '', embeds: [embed] });
	}
}

export default PlayCommand;
