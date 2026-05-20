import {
  ChatColor,
  OcgcoreCommonConstants,
  OcgcoreScriptConstants,
  YGOProMsgBase,
  YGOProMsgChaining,
  YGOProMsgPosChange,
  YGOProMsgSpSummoning,
  YGOProMsgSummoning,
  YGOProMsgUpdateCard,
  YGOProMsgWaiting,
} from 'ygopro-msg-encode';
import { EntityManager } from 'typeorm';
import { Context } from '../../src/app';
import { Client } from '../../src/client';
import { KoishiContextService } from '../../src/koishi';
import {
  DialoguesLookup,
  WordsLookup,
} from '../../src/feats/resource';
import { ClientKeyProvider } from '../../src/feats';
import { LegacyApiAuthService } from '../../src/services/legacy-api-auth-service';
import { KoaService } from '../../src/services/koa-service';
import {
  OnRoomGameStart,
  OnRoomJoin,
  OnRoomWin,
  Room,
  RoomManager,
} from '../../src/room';
import { DefinePlugin } from '../../src/utility/base-plugin';
import { ClientRoomField } from '../../src/utility';
import { generateVipKeyText } from './vip-key';
import { VipDialogueEntity } from './vip-dialogue.entity';
import { VipKeyEntity } from './vip-key.entity';
import { VipUserEntity } from './vip-user.entity';

type VipKeyUseResult = 0 | 1 | 2 | 3;

@DefinePlugin('vip')
export class VipPlugin {
  private logger = this.ctx.createLogger(this.constructor.name);
  private koishiContextService = this.ctx.get(() => KoishiContextService);
  private clientKeyProvider = this.ctx.get(() => ClientKeyProvider);
  private roomManager = this.ctx.get(() => RoomManager);
  private legacyApiAuth = this.ctx.get(() => LegacyApiAuthService);
  private koaService = this.ctx.get(() => KoaService);

  private enabled = this.ctx.config.getBoolean('ENABLE_VIP');
  private generateCount = this.ctx.config.getInt('VIP_GENERATE_COUNT') || 500;

  constructor(private ctx: Context) {}

  async init() {
    if (!this.enabled) {
      return;
    }
    if (!this.ctx.database) {
      this.logger.warn('VIP mode cannot be enabled because database is off.');
      return;
    }

    this.registerCommands();
    this.registerApiRoutes();
    this.registerResourceLookups();
    this.registerRoomHooks();
  }

  private registerCommands() {
    const koishi = this.koishiContextService.instance;
    this.koishiContextService.attachI18n('vip', {
      description: 'koishi_cmd_vip_desc',
    });

    koishi
      .command('vip [text:text]', '')
      .action(async ({ session }, text) => {
        const commandContext =
          this.koishiContextService.resolveCommandContext(session);
        if (!commandContext) {
          return;
        }
        await this.handleVipCommand(commandContext.client, text || '');
      });
  }

  private registerApiRoutes() {
    const router = this.koaService.router;

    router.get('/api/getkeys', async (koaCtx) => {
      if (
        !(await this.legacyApiAuth.auth(
          this.getQueryString(koaCtx.query.username),
          this.getQueryString(koaCtx.query.pass),
          'vip',
          'get_keys',
        ))
      ) {
        koaCtx.body = 'Unauthorized.';
        return;
      }
      const keyTypeText = this.getQueryString(koaCtx.query.keytype);
      koaCtx.body = await this.getVipKeys(
        keyTypeText ? Number.parseInt(keyTypeText, 10) : undefined,
      );
    });

    router.get('/api/vip/generatekeys', async (koaCtx) => {
      if (
        !(await this.legacyApiAuth.auth(
          this.getQueryString(koaCtx.query.username),
          this.getQueryString(koaCtx.query.pass),
          'vip',
          'generate_keys',
        ))
      ) {
        koaCtx.body = ['密码错误', 0];
        return;
      }
      const keyType = Number.parseInt(
        this.getQueryString(koaCtx.query.keytype) ||
          this.getQueryString(koaCtx.query.generatekey),
        10,
      );
      const count =
        Number.parseInt(this.getQueryString(koaCtx.query.count), 10) ||
        this.generateCount;
      await this.generateVipKeys(keyType, count);
      koaCtx.body = ['Keys generated', keyType.toString()];
    });
  }

  private registerResourceLookups() {
    this.ctx.middleware(WordsLookup, async (event, client, next) => {
      const result = await next();
      const words = await this.getUserWords(this.getClientKey(client));
      if (words && (await this.isClientVip(client))) {
        event.use([words]);
      }
      return result;
    });

    this.ctx.middleware(DialoguesLookup, async (event, client, next) => {
      const result = await next();
      const text = await this.getUserDialogueText(
        this.getClientKey(client),
        event.cardCode,
      );
      if (text && (await this.isClientVip(client))) {
        event.use([text]);
      }
      return result;
    });
  }

  private registerRoomHooks() {
    if (!this.ctx.config.getBoolean('ENABLE_WORDS')) {
      this.ctx.middleware(OnRoomJoin, async (event, client, next) => {
        await this.sendVipWords(event.room, client);
        return next();
      });
    }

    if (!this.ctx.config.getBoolean('ENABLE_DIALOGUES')) {
      this.ctx.middleware(YGOProMsgBase, async (msg, client, next) => {
        await this.handleDialogueMessage(msg, client);
        return next();
      });
    }

    this.ctx.middleware(OnRoomGameStart, async (event, _client, next) => {
      await Promise.all(
        event.room.playingPlayers.map(async (player) => {
          player.vipVictoryWords =
            (await this.isClientVip(player))
              ? await this.getUserVictoryWords(this.getClientKey(player))
              : undefined;
        }),
      );
      return next();
    });

    this.ctx.middleware(OnRoomWin, async (event, _client, next) => {
      const winnerPlayers = event.room.getDuelPosPlayers(event.winMsg.player!);
      const winner = winnerPlayers.find((player) => !!player.vipVictoryWords);
      if (winner?.vipVictoryWords) {
        await event.room.sendChat(winner.vipVictoryWords, ChatColor.PINK);
      }
      return next();
    });
  }

  private async handleVipCommand(client: Client, rawText: string) {
    const text = rawText.trim();
    if (!text) {
      await this.sendVipStatus(client);
      return;
    }

    const [actionRaw = '', ...rest] = text.split(/\s+/);
    const action = actionRaw.toLowerCase();
    if (action === 'help') {
      await client.sendChat('#{chat_order_vip_help}');
      await client.sendChat('#{chat_order_vip_status}');
      await client.sendChat('#{chat_order_vip_buy}');
      await client.sendChat('#{chat_order_vip_dialogues}');
      await client.sendChat('#{chat_order_vip_words}');
      await client.sendChat('#{chat_order_vip_victory}');
      return;
    }

    if (action === 'status') {
      await this.sendVipStatus(client, true);
      return;
    }

    if (action === 'buy') {
      await this.handleVipBuy(client, rest[0]);
      return;
    }

    if (action === 'dialogues') {
      await this.handleVipDialogueCommand(client, rest);
      return;
    }

    if (action === 'words') {
      await this.handleVipWordsCommand(client, rest);
      return;
    }

    if (action === 'victory') {
      await this.handleVipVictoryCommand(client, rest);
      return;
    }

    await this.sendVipStatus(client);
  }

  private async handleVipBuy(client: Client, key?: string) {
    if (!client.vpass) {
      await client.sendChat('#{vip_no_pass}', ChatColor.BABYBLUE);
      return;
    }

    const result = await this.useVipKey(this.getClientKey(client), key || '');
    if (result === 0) {
      await client.sendChat('#{vip_key_not_found}', ChatColor.RED);
    } else if (result === 1) {
      await client.sendChat(
        `#{vip_success_new_part1}${client.name_vpass}#{vip_success_new_part2}`,
        ChatColor.BABYBLUE,
      );
    } else if (result === 2) {
      await client.sendChat('#{vip_success_renew}', ChatColor.BABYBLUE);
    } else {
      await client.sendChat('Internal error', ChatColor.RED);
    }
  }

  private async handleVipDialogueCommand(client: Client, args: string[]) {
    if (!(await this.isClientVip(client))) {
      await this.sendVipStatus(client);
      return;
    }

    const codeText = args[0];
    const cardCode = Number.parseInt(codeText, 10);
    if (!codeText || !cardCode) {
      await client.sendChat('#{vip_invalid_card_code}', ChatColor.RED);
      return;
    }

    const word = args.slice(1).join(' ').trim();
    if (!word) {
      await this.removeUserDialogue(this.getClientKey(client), cardCode);
      await client.sendChat(
        `#{vip_cleared_dialogues_part1}${codeText}#{vip_cleared_dialogues_part2}`,
        ChatColor.BABYBLUE,
      );
      return;
    }

    await this.setUserDialogue(this.getClientKey(client), cardCode, word);
    await client.sendChat(
      `#{vip_set_dialogues_part1}${codeText}#{vip_set_dialogues_part2}`,
      ChatColor.BABYBLUE,
    );
  }

  private async handleVipWordsCommand(client: Client, args: string[]) {
    if (!(await this.isClientVip(client))) {
      await this.sendVipStatus(client);
      return;
    }

    const word = args.join(' ').trim();
    await this.setUserWords(this.getClientKey(client), word || null);
    await client.sendChat(
      word ? '#{vip_set_words}' : '#{vip_cleared_words}',
      ChatColor.BABYBLUE,
    );
  }

  private async handleVipVictoryCommand(client: Client, args: string[]) {
    if (!(await this.isClientVip(client))) {
      await this.sendVipStatus(client);
      return;
    }

    const word = args.join(' ').trim();
    await this.setUserVictoryWords(this.getClientKey(client), word || null);
    await client.sendChat(
      word ? '#{vip_set_victory}' : '#{vip_cleared_victory}',
      ChatColor.BABYBLUE,
    );
  }

  private async sendVipStatus(client: Client, display = false) {
    const user = await this.getUser(this.getClientKey(client));
    if (user?.isVip()) {
      await client.sendChat(
        display
          ? `#{vip_remain_part1}${this.formatDate(
              user.vipExpireDate!,
            )}#{vip_remain_part2}`
          : '#{vip_remain}',
        ChatColor.BABYBLUE,
      );
      return;
    }

    if (!user?.vipExpireDate) {
      await client.sendChat('#{vip_not_bought}', ChatColor.RED);
      return;
    }

    await client.sendChat(
      `#{vip_expired_part1}${this.formatDate(
        user.vipExpireDate,
      )}#{vip_expired_part2}`,
      ChatColor.RED,
    );
  }

  private async sendVipWords(room: Room, client: Client) {
    if (!(await this.isClientVip(client))) {
      return;
    }
    const words = await this.getUserWords(this.getClientKey(client));
    if (!words) {
      return;
    }
    await room.sendChat(words, ChatColor.PINK);
  }

  private async handleDialogueMessage(message: YGOProMsgBase, client: Client) {
    if (message instanceof YGOProMsgSummoning) {
      await this.sendDialogueByCardCode(client, message.code);
    } else if (message instanceof YGOProMsgSpSummoning) {
      await this.sendDialogueByCardCode(client, message.code);
    } else if (message instanceof YGOProMsgChaining) {
      if (this.canTriggerChainingDialogue(message, client)) {
        await this.sendDialogueByCardCode(client, message.code);
      }
    }

    this.updateReadyTrapState(client, message);
  }

  private async sendDialogueByCardCode(client: Client, cardCode: number) {
    if (!(await this.isClientVip(client))) {
      return;
    }
    const room = client.roomName
      ? this.roomManager.findByName(client.roomName)
      : undefined;
    if (!room) {
      return;
    }
    const dialogue = await this.getUserDialogueText(
      this.getClientKey(client),
      cardCode,
    );
    if (dialogue) {
      await room.sendChat(dialogue, ChatColor.PINK);
    }
  }

  private canTriggerChainingDialogue(
    message: YGOProMsgChaining,
    client: Client,
  ) {
    const fromSpellTrapZone =
      (message.location & OcgcoreScriptConstants.LOCATION_SZONE) !== 0;
    return fromSpellTrapZone && !!client.readyTrap;
  }

  private updateReadyTrapState(client: Client, message: YGOProMsgBase) {
    if (message instanceof YGOProMsgPosChange) {
      const isSpellTrapZone =
        (message.card.location & OcgcoreScriptConstants.LOCATION_SZONE) !== 0;
      const fromFacedown =
        (message.previousPosition & OcgcoreCommonConstants.POS_FACEDOWN) !== 0;
      const toFaceup =
        (message.currentPosition & OcgcoreCommonConstants.POS_FACEUP) !== 0;
      client.readyTrap = isSpellTrapZone && fromFacedown && toFaceup;
      return;
    }

    if (
      !(message instanceof YGOProMsgUpdateCard) &&
      !(message instanceof YGOProMsgWaiting)
    ) {
      client.readyTrap = false;
    }
  }

  private async getUser(key: string) {
    return this.ctx.database
      ?.getRepository(VipUserEntity)
      .findOne({ where: { key } });
  }

  private async getOrCreateUser(key: string, manager?: EntityManager) {
    const repo = (manager ?? this.ctx.database!).getRepository(VipUserEntity);
    let user = await repo.findOne({ where: { key } });
    if (user) {
      return user;
    }
    user = repo.create({ key });
    return repo.save(user);
  }

  private async isClientVip(client: Client) {
    if (!client.vpass) {
      return false;
    }
    const user = await this.getUser(this.getClientKey(client));
    return !!user?.isVip();
  }

  private async getUserWords(key: string) {
    const user = await this.getUser(key);
    return user?.words || null;
  }

  private async setUserWords(key: string, words: string | null) {
    const user = await this.getOrCreateUser(key);
    user.words = words;
    await this.ctx.database!.getRepository(VipUserEntity).save(user);
  }

  private async getUserVictoryWords(key: string) {
    const user = await this.getUser(key);
    return user?.victory || null;
  }

  private async setUserVictoryWords(key: string, victory: string | null) {
    const user = await this.getOrCreateUser(key);
    user.victory = victory;
    await this.ctx.database!.getRepository(VipUserEntity).save(user);
  }

  private async getUserDialogueText(key: string, cardCode: number) {
    const dialogue = await this.ctx.database
      ?.getRepository(VipDialogueEntity)
      .findOne({ where: { userKey: key, cardCode } });
    return dialogue?.text || null;
  }

  private async setUserDialogue(
    key: string,
    cardCode: number,
    text: string,
  ) {
    await this.getOrCreateUser(key);
    const repo = this.ctx.database!.getRepository(VipDialogueEntity);
    let dialogue = await repo.findOne({ where: { userKey: key, cardCode } });
    if (!dialogue) {
      dialogue = repo.create({ userKey: key, cardCode });
    }
    dialogue.text = text;
    await repo.save(dialogue);
  }

  private async removeUserDialogue(key: string, cardCode: number) {
    await this.ctx.database
      ?.getRepository(VipDialogueEntity)
      .softDelete({ userKey: key, cardCode });
  }

  private async getVipKeys(keyType?: number) {
    const where: any = { isUsed: false };
    if (keyType) {
      where.type = keyType;
    }
    const keys = await this.ctx.database!
      .getRepository(VipKeyEntity)
      .find({ where, order: { id: 'ASC' } });
    return keys.map((key) => key.toJSON());
  }

  private async generateVipKeys(keyType: number, count: number) {
    if (!Number.isFinite(keyType) || keyType <= 0) {
      return false;
    }
    const finalCount = Math.max(0, Math.min(count || this.generateCount, 5000));
    const repo = this.ctx.database!.getRepository(VipKeyEntity);
    const keys = new Set<string>();
    while (keys.size < finalCount) {
      keys.add(generateVipKeyText());
    }
    await repo.save(
      [...keys].map((key) =>
        repo.create({
          key,
          type: keyType,
        }),
      ),
    );
    return true;
  }

  private async useVipKey(
    userKey: string,
    vipKeyText: string,
  ): Promise<VipKeyUseResult> {
    if (!vipKeyText) {
      return 0;
    }
    let result: VipKeyUseResult = 3;
    await this.ctx.database!.transaction(async (manager) => {
      const vipKeyRepo = manager.getRepository(VipKeyEntity);
      const userRepo = manager.getRepository(VipUserEntity);
      const vipKey = await vipKeyRepo.findOne({
        where: { key: vipKeyText, isUsed: false },
      });
      if (!vipKey) {
        result = 0;
        return;
      }

      const user = await this.getOrCreateUser(userKey, manager);
      const previousDate = user.vipExpireDate || null;
      const baseTime =
        previousDate && previousDate.getTime() > Date.now()
          ? previousDate.getTime()
          : Date.now();
      user.vipExpireDate = new Date(baseTime + vipKey.type * 86400_000);
      await userRepo.save(user);

      vipKey.isUsed = true;
      vipKey.usedByKey = user.key;
      await vipKeyRepo.save(vipKey);
      result = previousDate ? 2 : 1;
    });
    return result;
  }

  private getClientKey(client: Client) {
    return this.clientKeyProvider.getClientKey(client);
  }

  private getQueryString(value: unknown) {
    if (Array.isArray(value)) {
      return value[0] ? String(value[0]) : '';
    }
    return value == null ? '' : String(value);
  }

  private formatDate(date: Date) {
    const pad = (value: number) => value.toString().padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
      date.getDate(),
    )} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(
      date.getSeconds(),
    )}`;
  }
}

declare module '../../src/client' {
  interface Client {
    vipVictoryWords?: string | null;
  }
}

ClientRoomField()(Client.prototype, 'vipVictoryWords');
