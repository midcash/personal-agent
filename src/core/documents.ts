import {defineEntry} from '@earendil-works/pi-durable';

export const AlarmFired = defineEntry<{
  taskKey: string;
  until: number;
  firedAt: string;
}>('chronomind.alarm-fired');
