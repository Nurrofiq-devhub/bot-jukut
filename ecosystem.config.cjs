const path = require('node:path');

const projectDirectory = __dirname;

module.exports = {
  apps: [
    {
      name: 'ayam-jukut-wa-bot',
      cwd: projectDirectory,
      script: path.join(projectDirectory, 'src', 'index.js'),
      autorestart: true,
      restart_delay: 3000,
      max_memory_restart: '300M',
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};