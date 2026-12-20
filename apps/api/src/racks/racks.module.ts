import { Module } from '@nestjs/common';
import { RackLocationController, RacksController, RackStaffGuard } from './racks.controller.js';
import { RacksService } from './racks.service.js';

@Module({
  controllers: [RacksController, RackLocationController],
  providers: [RackStaffGuard, RacksService],
})
export class RacksModule {}
