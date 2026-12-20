import { Request, Response, NextFunction } from 'express';
import { MetricsService } from '../services/metrics.service.js';
import { expectQuery } from '../lib/validation.js';

export class MetricsController {
  constructor(private metricsService: MetricsService) {}

  getOverview = (req: Request, res: Response, next: NextFunction) => {
    try {
      expectQuery(req.query);
      const metrics = this.metricsService.getMetrics();
      res.json({ success: true, data: metrics });
    } catch (err) {
      next(err);
    }
  };
}
