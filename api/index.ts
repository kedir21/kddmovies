import express from 'express';
import { createApiRouter } from '../server/createApiRouter';

const app = express();
app.use(express.json());

const apiRouter = createApiRouter();
app.use('/api', apiRouter);
app.use('/', apiRouter);

export default app;
