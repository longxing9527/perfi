import path from 'node:path';
import type { AppConfig } from './config.ts';
import { Db } from './db/database.ts';
import { SecretBox, loadMasterKey } from './lib/crypto.ts';
import { newId } from './lib/ids.ts';
import { nowIso } from './lib/time.ts';
import { AcceptanceService } from './services/acceptance.ts';
import { DirectoryService } from './services/directory.ts';
import { ExtractionService } from './services/extraction.ts';
import { ItemsService } from './services/items.ts';
import { JobsService } from './services/jobs.ts';
import { MaterialsService } from './services/materials.ts';
import { MeetingsService } from './services/meetings.ts';
import { MinutesService } from './services/minutes.ts';
import { NotificationsService } from './services/notifications.ts';
import { ReminderService } from './services/reminders.ts';
import { SettingsService } from './services/settings.ts';
import { TranscriptionService } from './services/transcription.ts';
import { VoiceService } from './services/voice.ts';
import { Worker } from './services/worker.ts';

export class Core {
  declare db: Db;
  declare config: AppConfig;
  declare secretBox: SecretBox;
  declare clock: () => Date;
  declare settings: SettingsService;
  declare directory: DirectoryService;
  declare notifications: NotificationsService;
  declare jobs: JobsService;
  declare materials: MaterialsService;
  declare extraction: ExtractionService;
  declare items: ItemsService;
  declare acceptance: AcceptanceService;
  declare reminders: ReminderService;
  declare voice: VoiceService;
  declare transcription: TranscriptionService;
  declare meetings: MeetingsService;
  declare minutes: MinutesService;
  declare worker: Worker;

  constructor(config: AppConfig) {
    this.config = config;
    this.db = new Db(path.join(config.dataDir, 'perfi.db'));
    this.secretBox = new SecretBox(loadMasterKey(config.masterKeyPath));
    this.clock = config.now ?? (() => new Date());
    this.settings = new SettingsService(this);
    this.directory = new DirectoryService(this);
    this.notifications = new NotificationsService(this);
    this.jobs = new JobsService(this);
    this.materials = new MaterialsService(this);
    this.extraction = new ExtractionService(this);
    this.items = new ItemsService(this);
    this.acceptance = new AcceptanceService(this);
    this.reminders = new ReminderService(this);
    this.voice = new VoiceService(this);
    this.transcription = new TranscriptionService(this);
    this.meetings = new MeetingsService(this);
    this.minutes = new MinutesService(this);
    this.worker = new Worker(this);
  }

  now(): Date {
    return this.clock();
  }

  audit(actorId: string | null, action: string, targetType: string | null, targetId: string | null, meta: Record<string, unknown> = {}): void {
    try {
      this.db.run(
        'INSERT INTO audit_log(id, actor_id, action, target_type, target_id, meta, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
        newId('aud'),
        actorId,
        action,
        targetType,
        targetId,
        JSON.stringify(meta),
        nowIso(this.now()),
      );
    } catch {
      // audit failures must not break business operations
    }
  }

  close(): void {
    this.worker.stop();
    this.db.close();
  }
}
