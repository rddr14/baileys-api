module.exports = {
  apps: [
    {
      name: 'baileys-api',
      script: 'src/server.js',
      instances: 1,
      autorestart: true,
      watch: false,
      max_memory_restart: '1G',
      // Folga para o shutdown gracioso (timeout de segurança ~10s) sem SIGKILL prematuro.
      kill_timeout: 15000,
      env: {
        NODE_ENV: 'production',
        PORT: 3000
      }
    }
  ]
};

