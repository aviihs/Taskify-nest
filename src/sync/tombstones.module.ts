import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Tombstone, TombstoneSchema } from './schemas/tombstone.schema';
import { TombstonesService } from './tombstones.service';

/** Kept apart from SyncModule so notes and labels can use it without a cycle. */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Tombstone.name, schema: TombstoneSchema },
    ]),
  ],
  providers: [TombstonesService],
  exports: [TombstonesService],
})
export class TombstonesModule {}
