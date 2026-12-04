/* Initialize PostgreSQL and inject admin routes before the backend's 404 handler. */
'use strict';

require('dotenv').config();
const db = require('./database/postgres.js');

async function start() {
  await db.initialize();

  const expressPath = require.resolve('express');
  const express = require(expressPath);
  let routesRegistered = false;
  const patchedExpress = (...args) => {
    const app = express(...args);
    const originalUse = app.use.bind(app);
    app.use = (...middleware) => {
      const handler = middleware.length === 1 ? middleware[0] : null;
      if (!routesRegistered && typeof handler === 'function' && handler.length === 2) {
        require('./admin-routes.js')(app, db);
        routesRegistered = true;
      }
      return originalUse(...middleware);
    };
    return app;
  };
  Object.assign(patchedExpress, express);
  require.cache[expressPath].exports = patchedExpress;
  require('./server.js');
}

start().catch(async (error) => {
  console.error('[startup] PostgreSQL initialization failed:', error.code || 'unknown');
  await db.close();
  process.exitCode = 1;
});
