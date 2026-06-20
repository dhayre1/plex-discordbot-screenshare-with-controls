import 'dotenv/config.js';
import PlexBot from './Structures/Client.js';
import Logger from './Utilities/Logger.js';

const logger = new Logger('Main');

/**
 * Start the bot
 */
async function main() {
	try {
		logger.log('Initializing Media Discord Bot...');

		const backend = (process.env.MEDIA_BACKEND || 'plex').toLowerCase();
		if (backend !== 'plex' && backend !== 'jellyfin') {
			logger.error(`Invalid MEDIA_BACKEND="${process.env.MEDIA_BACKEND}". Must be "plex" or "jellyfin".`);
			process.exit(1);
		}
		logger.log(`Backend: ${backend}`);

		// Validate required environment variables.
		// In multi-VM mode (GUILD_VM_CONFIG set) the per-VM creds live in the
		// JSON config, so they are not required at the process level.
		const alwaysRequired = ['TOKEN', 'CLIENT_ID'];
		const singleVmPlex     = ['IP', 'PORT', 'PLEX_TOKEN', 'PLEX_CLIENT_ID', 'MACHINE_IDENT'];
		const singleVmJellyfin = ['JELLYFIN_URL', 'JELLYFIN_API_KEY', 'JELLYFIN_USER_ID'];

		const multiVM = !!process.env.GUILD_VM_CONFIG;
		let requiredEnvVars;
		if (multiVM) {
			requiredEnvVars = alwaysRequired;
		} else if (backend === 'jellyfin') {
			requiredEnvVars = [...alwaysRequired, ...singleVmJellyfin];
		} else {
			requiredEnvVars = [...alwaysRequired, ...singleVmPlex];
		}

		const missingEnvVars = requiredEnvVars.filter(envVar => !process.env[envVar]);

		if (missingEnvVars.length > 0) {
			logger.error(`Missing required environment variables (backend=${backend}): ${missingEnvVars.join(', ')}`);
			process.exit(1);
		}

		if (multiVM) {
			logger.success('Multi-VM mode enabled (GUILD_VM_CONFIG is set)');
		}
		logger.success('All required environment variables found');

		const bot = new PlexBot();
		await bot.start();

		logger.success('Bot started successfully');
	} catch (error) {
		logger.error(`Fatal error: ${error.message}`);
		process.exit(1);
	}
}

process.on('uncaughtException', error => {
	logger.error(`Uncaught Exception: ${error.message}`);
	process.exit(1);
});

process.on('unhandledRejection', error => {
	logger.error(`Unhandled Rejection: ${error.message}`);
	process.exit(1);
});

main();
