import express from 'express';
import helmet from 'helmet';
import { apiCors } from './middleware/cors.js';
import { rateLimit } from 'express-rate-limit';
import { randomUUID } from 'node:crypto';
import api from './routes/api.js';
import { errorHandler } from './middleware/errors.js';
import { HttpError } from './lib/http.js';
import { trustProxySetting } from './lib/proxy.js';
export const app=express();
app.disable('x-powered-by');
app.set('trust proxy', trustProxySetting());
app.use(helmet({contentSecurityPolicy:{directives:{'script-src':["'self'","'unsafe-eval'"],'img-src':["'self'",'data:','https:'],'style-src':["'self'","'unsafe-inline'"],'upgrade-insecure-requests':process.env.NODE_ENV==='production' ? [] : null}},strictTransportSecurity:process.env.NODE_ENV==='production' ? undefined : false}));
app.use((req,res,next)=>{req.requestId=randomUUID();res.set('X-Correlation-ID',req.requestId);res.on('finish',()=>{if(req.path.startsWith('/api/'))console.log(JSON.stringify({id:req.requestId,method:req.method,path:req.path,status:res.statusCode}));});next();});
app.use('/api', apiCors);
app.use('/api', (req,res,next) => {
  if (['POST','PUT','PATCH'].includes(req.method) && (Number(req.get('content-length')) > 0 || req.get('transfer-encoding')) && !req.is('application/json')) {
    return next(new HttpError(415,'Envía el cuerpo con Content-Type: application/json.'));
  }
  next();
});
app.use(express.json({limit:'128kb'}));
app.use('/api',rateLimit({windowMs:60000,limit:300,standardHeaders:'draft-8',legacyHeaders:false,message:{status:'error',error:{message:'Demasiadas solicitudes.'}}}));
app.use('/api',(req,res,next)=>{res.set('Cache-Control','no-store');next();});
app.get('/', (_req, res) => res.redirect(302, '/api/v1'));
app.use('/api/v1',api);
app.use('/api',api);
app.use('/api',(_req,_res)=>{throw new HttpError(404,'Ruta de API no encontrada.');});
app.use((_req,_res)=>{throw new HttpError(404,'Ruta no encontrada.');});
app.use(errorHandler);
