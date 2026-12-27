/**
 *
 *      iobroker pjlink Adapter
 *
 *      Copyright (c) 2022-2026, Bannsaenger <bannsaenger@gmx.de>
 *
 *      MIT License
 *
 */

const utils = require('@iobroker/adapter-core');
const net = require('node:net');
const crypto = require('node:crypto');
// create a random hex string auf the given size. E.g. size=4 will create a random hex string with 4 characters
const genRanHex = size => [...Array(size)].map(() => Math.floor(Math.random() * 16).toString(16)).join('');

// possible query types
const queries = ['POWR', 'INPT', 'CLSS', 'AVMT', 'ERST', 'LAMP', 'INST', 'NAME', 'INF1', 'INF2', 'INFO'];

/**
 * connectionState:
 * NEW:                 When no connection attempt was made till now
 * CONNECTING:          When the connection attempt is running
 * CONNECTED:           When everytiung runs fine. Also when no authentication is needed, then the connection is established without any further doing
 * AUTH1:               When the old authentication is supported
 * AUTH2:               When we have to use the new authentication process
 * READY:               After all authentication is done and we can send data
 * CLOSED:              When something closed the client or inactivity timeout was reached
 * FAILED:              When a connection attempt failed
 * RECONNECT_WAITING:   When the connection has failed and the reconnect time is running
 */
/**
 * Projector status constants
 * Four possible power states:
 * 0 /	pjlink.POWER.OFF
 * 1 /	pjlink.POWER.ON
 * 2 /	pjlink.POWER.COOLING_DOWN
 * 3 /	pjlink.POWER.WARMING_UP
 */
const ERRORS = {
    OK: null,
    ERR1: 'Undefined command',
    ERR2: 'Out of parameter',
    ERR3: 'Unavailable time',
    ERR4: 'Projector/Display failure',
    ERRA: 'Authorization failed',
    ERRM: 'Command reply mismatch',
    ERRD: 'Not connected',
};

class Pjlink extends utils.Adapter {
    /**
     * @param {Partial<utils.AdapterOptions>} [options] Options from js-controller
     */
    constructor(options) {
        super({
            ...options,
            name: 'pjlink',
        });
        // register callback functions
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));

        // prepare global instance variables
        this.projector = {};
        this.connectionState = 'NEW'; // connection state of the projector, see connectionState above
        this.projectorRandom4 = ''; // the actual random 4 bytes from the projector, used for authentication
        this.projectorRandom16 = ''; // the actual random 16 bytes from the projector, used for authentication
        this.controllerRandom16 = genRanHex(32); // the random 16 bytes from the controller, used for authentication (these are 32 characters ;-(()
        this.cmdWaiting = ''; // the command which is waiting for an answer, so no new command can be sent and when the answer arives we know which command was sent
        this.teleBuf = []; // buffer for the data to send to the projector, so we can add some commands and let them be processed one after another
        this.poweredOn = false; // true if the power state is 1 (Power ON), used for status queries for which power must be ON
        this.firstRunDone = false; // true if the first run (query status on adapter startup) is done
        this.firstRunPowered = false; // true if the first run (query status on adapter startup with power = ON) is done
        this.skippedShortCycles = -1; // number of skipped short cycles after power ON event. Will be set to the config value and decremented. -1 is expired
        this.statusQueryInfo = {};
        this.statusQueryInfo.startupPowered = [];
        this.statusQueryInfo.startup = [];
        this.statusQueryInfo.long = [];
        this.statusQueryInfo.longPowered = [];
        this.statusQueryInfo.short = [];
        this.statusQueryInfo.shortPowered = [];
        this.numStatusQryForInfo = 1; // after this number of status query a information query will be processed
        this.actStatusQryForInfo = 0; // actual number of skipped status queries
        this.unavailableTime = false; // true if the projector send the error "unavailable time" for the first time
        this.timers = {}; // a place to store timers
        this.timers.connectTimer = undefined;
        this.timers.reconnectTimer = undefined;
        this.timers.statusDelay = undefined;
        this.connection = undefined; // connection to the projector
    }

    /**
     * Is called when databases are connected and adapter received configuration.
     */
    async onReady() {
        try {
            // Reset the connection indicator during startup
            this.setState('info.connection', false, true);

            this.numStatusQryForInfo = Math.floor(this.config.informationDelay / this.config.statusDelay);

            await this.buildStatusQueryInfo();

            // In order to get state updates, you need to subscribe to them. The following line adds a subscription for our variable we have created above.
            this.subscribeStates('power');
            this.subscribeStates('input');
            this.subscribeStates('setMute');

            this.log.info(
                `PJLink connecting to host: ${this.config.host}:${this.config.port} (connect timeout: ${this.config.connectTimeout} ms) (socket timeout: ${this.config.socketTimeout} ms)`,
            );

            // try to communicate to the projector
            this.connectProjector();
        } catch (err) {
            this.errorHandler(err, 'onReady');
        }
    }

    /**********************************************************************************************
     * Methods for connection handling
     **********************************************************************************************/
    /* #region connection handling */
    /**
     * Called to reconnect to the projector
     */
    connectProjector() {
        try {
            this.log.info(`PJLink trying to (re)connect to projector`);
            // Reset the connection indicator during reconnect
            this.setState('info.connection', false, true);
            this.cmdWaiting = '';
            this.connectionState = 'CONNECTING';
            this.connection = net.connect(
                { port: this.config.port, host: this.config.host },
                this.onClientConnect.bind(this),
            );

            //callbacks
            this.dataCB = this.onClientData.bind(this);
            this.errorCB = this.onClientError.bind(this);
            this.closeCB = this.onClientClose.bind(this);
            this.timeoutCB = this.onClientInactivityTimeout.bind(this);

            this.connection.on('data', this.dataCB);
            this.connection.on('error', this.errorCB);
            this.connection.on('close', this.closeCB);
            this.connection.on('timeout', this.timeoutCB);
            this.connection.setTimeout(this.config.socketTimeout); // the inactivity timeout for the socket, after this time the socket must be closed and reconnected
            this.connection.setNoDelay(true);

            // set the connection timeout, but only if not running
            this.clearTimeout(this.timers.connectTimer);
            this.timers.connectTimer = this.setTimeout(this.onClientTimeout.bind(this), this.config.connectTimeout);
            // and set the reconnect delay in advance, but only if not running
            this.clearTimeout(this.timers.reconnectTimer);
            this.timers.reconnectTimer = this.setTimeout(this.connectProjector.bind(this), this.config.reconnectDelay);
        } catch (err) {
            this.errorHandler(err, 'reconnectProjector');
        }
    }
    /* #endregion */

    /**********************************************************************************************
     * Methods related to TCP Client handling
     **********************************************************************************************/
    /* #region Client handling */
    // #################################### NET ####################################
    /**
     * is called when client has data to send to the projector.
     * Data is held in this.teleBuf. So clientSendData is called until the buffer is empty
     */
    clientSendData() {
        try {
            if (this.cmdWaiting !== '') {
                return; // if a command is waiting for an answer, we cannot send new data
            }
            if (this.teleBuf.length === 0) {
                return; // nothing to send
            }
            const data = this.teleBuf.shift(); // send the first command in the buffer
            this.cmdWaiting = data; // remember the sent command
            this.log.debug(`Projector: with ${this.config.host} send data: <${data.toString().replace(/\r/g, '')}>`);
            this.connection.write(data);
            this.connection.setTimeout(this.config.socketTimeout); // the time for the answer
        } catch (err) {
            this.errorHandler(err, 'onClientConnect');
        }
    }

    /**
     * is called when client has connected
     */
    onClientConnect() {
        try {
            clearTimeout(this.timers.connectTimer);
            clearTimeout(this.timers.reconnectTimer);
            this.connectionState = 'CONNECTED';
            this.log.debug(`Projector: with ${this.config.host} connected`);
            // now try to authenticate
        } catch (err) {
            this.errorHandler(err, 'onClientConnect');
        }
    }

    /**
     * is called when the client connection runs into a timeout on connection attempt
     */
    onClientTimeout() {
        try {
            clearTimeout(this.timers.connectTimer);
            this.log.debug(`Projector: with ${this.config.host} connection has timed out`);
            this.connectionState = 'CLOSED';
            this.connection?.destroy();
            this.connection = undefined;
            this.teleBuf = []; // clear the buffer, because the connection is closed and we cannot send any more data
            // Reset the connection indicator
            this.setState('info.connection', false, true);
        } catch (err) {
            this.errorHandler(err, 'onClientTimeout');
        }
    }

    /**
     * is called when the client connection runs into a timeout on inactivity, so no data was sent or received for the specified time
     */
    onClientInactivityTimeout() {
        try {
            clearTimeout(this.timers.connectTimer);
            this.log.debug(
                `Projector: with ${this.config.host} connection has timed out on inactivity. Closing connection`,
            );
            this.connectionState = 'CLOSED';
            this.connection?.destroy();
            this.connection = undefined;
            this.teleBuf = []; // clear the buffer, because the connection is closed and we cannot send any more data
            // set the reconnect delay
            clearTimeout(this.timers.reconnectTimer);
            this.timers.reconnectTimer = this.setTimeout(this.connectProjector.bind(this), this.config.reconnectDelay);
            // Reset the connection indicator
            this.setState('info.connection', false, true);
        } catch (err) {
            this.errorHandler(err, 'onClientInactivityTimeout');
        }
    }

    /**
     * is called when specified client connection has an error
     *
     * @param {Error} err the error occured
     }
     */
    onClientError(err) {
        try {
            clearTimeout(this.timers.connectTimer);
            this.log.info(`Projector: with ${this.config.host} has an error: ${err.toString()}`);
            this.connectionState = 'FAILED';
            this.connection?.destroy();
            this.connection = undefined;
            this.teleBuf = []; // clear the buffer, because the connection is closed and we cannot send any more data
            // Reset the connection indicator
            this.setState('info.connection', false, true);
            // and set the reconnect delay in advance, but only if not running
            this.clearTimeout(this.timers.reconnectTimer);
            this.timers.reconnectTimer = this.setTimeout(this.connectProjector.bind(this), this.config.reconnectDelay);
        } catch (err) {
            this.errorHandler(err, 'onClientError');
        }
    }

    /**
     * is called when specified client connection is closed
     */
    onClientClose() {
        try {
            clearTimeout(this.timers.connectTimer);
            this.log.info(`TCP Client: to ${this.config.host} is closed`);
            this.connectionState = 'CLOSED';
            this.connection?.destroy();
            this.connection = undefined;
            this.teleBuf = []; // clear the buffer, because the connection is closed and we cannot send any more data
            this.skippedShortCycles = -1; // set to expired, the status timer does not count without a connection
            // Reset the connection indicator
            this.setState('info.connection', false, true);
            // and set the reconnect delay in advance, but only if not running
            this.clearTimeout(this.timers.reconnectTimer);
            this.timers.reconnectTimer = this.setTimeout(this.connectProjector.bind(this), this.config.reconnectDelay);
        } catch (err) {
            this.errorHandler(err, 'onClientClose');
        }
    }

    /**
     * called if client is ready to send new data
     */
    onClientContinue() {
        try {
            this.log.debug(`TCP Client: to ${this.config.host} stream can continue`);
        } catch (err) {
            this.errorHandler(err, 'onClientContinue');
        }
    }

    /**
     * called if client receives data
     *
     * @param {Buffer} dataBuf the data received
     */
    async onClientData(dataBuf) {
        try {
            let data;
            let fullMatch;
            let authRequired;
            let additionalData;

            if (typeof dataBuf === 'object' && dataBuf.toString) {
                data = dataBuf.toString();
            }
            data = data.trim(); // cut off trailing CR
            if (data.length === 0) {
                return;
            }
            this.log.debug(`TCP Client: to ${this.config.host} got data <${data.toString().replace(/\r/g, '')}>`);

            // *************************************************************************
            // check whether it is an authentication command or a normal command answer
            fullMatch = data.match(/^PJLINK (0|1|2)\s?(.*)\r?/); // zerlegen in die einzelnen Bestandteile: z.B. PJLINK 1 87627362736
            if (fullMatch) {
                authRequired = fullMatch[1] || '0';
                additionalData = fullMatch[2] || '';
                this.cmdWaiting = ''; // reset the waiing in authentication process
            } else {
                this.log.silly(`no AUTH data received, so we can process the answer of the projector`);
            }
            if (authRequired === '0') {
                this.log.info(`TCP Client: to ${this.config.host} got PJLINK 0, no authentication required`);
                this.connectionState = 'READY';
                this.teleBuf.push(`%1POWR ?\r`); // add the authentication command to the buffer
                // Set the connection indicator during startup
                this.setState('info.connection', true, true);
            } else if (authRequired === '1') {
                this.log.info(`TCP Client: to ${this.config.host} got PJLINK 1, authentication required`);
                this.projectorRandom4 = additionalData; // remember the random 4 bytes from the projector for authentication stage 2
                if (this.config.class === 1) {
                    this.teleBuf.push(`${this.calcClass1Digest()}%1POWR ?\r`); // add the authentication command to the buffer
                    this.connectionState = 'AUTH1';
                } else if (this.config.class === 2) {
                    this.teleBuf.push(`PJLINK 2\r`); // check higher security level
                }
            } else if (authRequired === '2') {
                this.log.info(`TCP Client: to ${this.config.host} got PJLINK 2, extended authentication required`);
                this.connectionState = 'AUTH2';
                this.projectorRandom16 = additionalData.slice(0, 32); // remember the random 16 bytes from the projector for authentication stage 2 (remember these are 32 characters)
                this.teleBuf.push(`${this.controllerRandom16}${this.calcClass2Digest()}%1POWR ?\r`); // add the authentication command to the buffer
                this.log.debug(
                    `PJLink: calculated hash: ${this.calcClass2Digest()} from projectorRandom16: ${this.projectorRandom16} controllerRandom: ${this.controllerRandom16} and password`,
                );
            }

            // *************************************************************************
            // check whether it is an normal command answer
            fullMatch = data.match(/^(%)(\d)([A-Z0-9]{4})=(.*)\r?/); // zerlegen ind die einzelnen Blöcke: z.B. % 1 POWR 0
            if (fullMatch && fullMatch[1] === '%') {
                // found real command or query answer, so we can process it
                const recClass = fullMatch[2] || '1';
                const recCmd = fullMatch[3] || '';
                const recData = fullMatch[4] || '';

                // first check whether it is an error answer
                if (recData === 'ERRA' && (this.connectionState === 'AUTH1' || this.connectionState === 'AUTH2')) {
                    this.log.error(
                        `Projector: with ${this.config.host} got error answer: ${ERRORS.ERRA}, could not authenticate, terminating instance`,
                    );
                    this.setState('info.connection', false, true);
                    this.terminate();
                }
                // finally we are connected, no matter what error answer we got, so set the connection state to READY
                this.setState('info.connection', true, true);
                this.connectionState = 'READY';

                // parse the errors
                /*  OK: null,
                    ERR1: 'Undefined command',
                    ERR2: 'Out of parameter',
                    ERR3: 'Unavailable time',
                    ERR4: 'Projector/Display failure',
                    ERRA: 'Authorization failed',
                    ERRM: 'Command reply mismatch',
                    ERRD: 'Not connected',
                */
                // the data should now contain an error if it is there
                if (Object.prototype.hasOwnProperty.call(ERRORS, recData)) {
                    switch (recData) {
                        case 'OK': // everything is fine
                            break;

                        case 'ERR3': // Unavailable time
                            if (!this.unavailableTime) {
                                this.unavailableTime = true;
                                this.log.warn(
                                    `onClientData (command: ${recCmd}), Projector is actualy unavailable. This is only logged once`,
                                );
                            }
                            break;

                        case 'ERR1': // Undefined command
                        case 'ERR2': // Out of parameter
                        case 'ERRA': // Authorization failed
                        case 'ERRM': // Command reply mismatch
                        case 'ERRD': // Not connected
                            this.unavailableTime = false;
                            this.log.error(
                                `onClientData (command: ${recCmd}), Projector send error: ${ERRORS[recData]}`,
                            );
                            break;

                        case 'ERR4': // Projector/Display failure
                        default:
                            this.unavailableTime = true;
                            this.errorHandler('Projector/Display failure', `onClientData (command: ${recCmd})`);
                            // reset connection state
                            this.setState('info.connection', false, true);
                            // stop/restart timers
                            this.clearInterval(this.timers.statusDelay);
                            this.timers.statusDelay = undefined;
                            if (!this.timers.reconnectTimer) {
                                // Start reconnection only once
                                this.timers.reconnectTimer = this.setTimeout(
                                    this.connectProjector.bind(this),
                                    this.config.reconnectDelay,
                                );
                            }
                    }
                } else {
                    // no error, so we can process the answer
                    this.log.debug(
                        `onClientData got answer from command: '${recCmd}', class: '${recClass}', value '${JSON.stringify(recData)}'`,
                    );
                    // reset unavailable time
                    this.unavailableTime = false;

                    // only if the reconnect timer is not cleared, this means, that the connection has been freshley established
                    if (this.timers.reconnectTimer) {
                        this.log.info(`PJLink established connection to the projector`);

                        // get the status info on startup
                        this.doStatusQuery('startup');

                        // clear the reconnect mechanism
                        this.clearInterval(this.timers.reconnectTimer);
                        this.timers.reconnectTimer = undefined;

                        // start timer for status and information update, but only if not running
                        this.timers.statusDelay ??= this.setInterval(
                            this.getProjectorStatus.bind(this),
                            this.config.statusDelay,
                        );

                        // set connection state
                        this.setState('info.connection', true, true);
                    }

                    // now parse the return values
                    /*let fan = 0;
                    let lamp = 0;
                    let temperature = 0;
                    let cover = 0;
                    let filter = 0;
                    let other = 0;*/
                    switch (recCmd) {
                        case 'ERROR':
                            // only for error handling in callback.
                            break;

                        case 'POWR': // GETPOWERSTATE
                            this.setState('powerStatus', parseInt(recData), true);
                            if (recData === '1') {
                                this.poweredOn = true;
                                if (this.skippedShortCycles != -1) {
                                    this.skippedShortCycles = this.config.skippedCyclesAfterPowerOn;
                                }
                            } else {
                                this.poweredOn = false;
                                this.skippedShortCycles = 0; // reset expired
                            }
                            break;

                        case 'INPT': // GETINPUT
                            this.setState('input', parseInt(recData), true);
                            break;

                        case 'AVMT': // GETMUTE
                            if (typeof recData === 'string' && recData.length > 1) {
                                let c = recData.substring(0, 1);
                                let v = recData.substring(1, 2) == '1';
                                let vid = c == '1' || c == '3' ? v : false;
                                let aud = c == '2' || c == '3' ? v : false;

                                this.setState('videoMuteStatus', vid, true);
                                this.setState('audioMuteStatus', aud, true);
                                this.setState('setMute', parseInt(recData), true); // new extended mute status
                            }
                            break;
                        /*
                        case 'GETERRORS':
                            if (recData) {
                                fan = recData.fan === 'warning' ? 1 : recData.fan === 'error' ? 3 : 0;
                                lamp = recData.lamp === 'warning' ? 1 : recData.lamp === 'error' ? 3 : 0;
                                temperature = recData.temperature === 'warning' ? 1 : recData.temperature === 'error' ? 3 : 0;
                                cover = recData.cover === 'warning' ? 1 : recData.cover === 'error' ? 3 : 0;
                                filter = recData.filter === 'warning' ? 1 : recData.filter === 'error' ? 3 : 0;
                                other = recData.other === 'warning' ? 1 : recData.other === 'error' ? 3 : 0;
                            }
                            this.setState('deviceInfo.fanErrorStatus', fan, true);
                            this.setState('deviceInfo.lampErrorStatus', lamp, true);
                            this.setState('deviceInfo.temperatureErrorStatus', temperature, true);
                            this.setState('deviceInfo.coverOpenStatus', cover, true);
                            this.setState('deviceInfo.filterErrorStatus', filter, true);
                            this.setState('deviceInfo.otherErrorStatus', other, true);
                            break;

                        case 'GETLAMPS':
                            this.setState(
                                'deviceInfo.lamps.lamp1Status',
                                parseInt(state[0].on === false ? '0' : '1'),
                                true,
                            );
                            this.setState('deviceInfo.lamps.lamp1Hours', parseInt(state[0].hours), true);

                            for (let lamps = 1; lamps < state.length; lamps++) {
                                const index = lamps + 1;
                                await this.extendObject(`deviceInfo.lamps.lamp${index}Status`, {
                                    type: 'state',
                                    common: {
                                        role: 'info.status',
                                        name: {
                                            en: `Status of lamp ${index}`,
                                            de: `Status der Lampe ${index}`,
                                            ru: `Статус лампы ${index}`,
                                            pt: `Estado da lâmpada ${index}`,
                                            nl: `Status van lamp ${index}`,
                                            fr: `État du feu ${index}`,
                                            it: `Stato della lampada ${index}`,
                                            es: `Estado de la lámpara ${index}`,
                                            pl: `Status lampy ${index}`,
                                            uk: `Статус лампи ${index}`,
                                            'zh-cn': `口粮${index}`,
                                        },
                                        type: 'number',
                                        states: {
                                            0: 'Off',
                                            1: 'On',
                                        },
                                        read: true,
                                        write: false,
                                        def: 0,
                                    },
                                    native: {},
                                });
                                await this.extendObject(`deviceInfo.lamps.lamp${index}Hours`, {
                                    _id: 'deviceInfo.lamps.lamp1Hours',
                                    type: 'state',
                                    common: {
                                        role: 'value',
                                        name: {
                                            en: `Lighting time of lamp ${index}`,
                                            de: `Leuchtdauer der Lampe ${index}`,
                                            ru: `Время освещения лампы ${index}`,
                                            pt: `Tempo de iluminação da lâmpada ${index}`,
                                            nl: `Verlichtingstijd van lamp ${index}`,
                                            fr: `Temps d'éclairage de la lampe ${index}`,
                                            it: `Tempo di illuminazione della lampada ${index}`,
                                            es: `Tiempo de iluminación de la lámpara ${index}`,
                                            pl: `Czas świetlny lampy ${index}`,
                                            uk: `Час освітлення лампи ${index}`,
                                            'zh-cn': `A. 灯${index}`,
                                        },
                                        type: 'number',
                                        min: 0,
                                        max: 99999,
                                        read: true,
                                        write: false,
                                        def: 0,
                                    },
                                    native: {},
                                });
                                this.setState(
                                    `deviceInfo.lamps.lamp${index}Status`,
                                    parseInt(state[lamps].on === false ? '0' : '1'),
                                    true,
                                );
                                this.setState(`deviceInfo.lamps.lamp${index}Hours`, parseInt(state[lamps].hours), true);
                            }
                            break;

                        case 'GETINPUTS':
                            this.setState('deviceInfo.inputsAvailable', JSON.stringify(state), true);
                            break;

                        case 'GETNAME':
                            this.setState('deviceInfo.projectorName', JSON.stringify(state), true);
                            break;

                        case 'GETMANUFACTURER':
                            this.setState('deviceInfo.projectorManufacturer', JSON.stringify(state), true);
                            break;

                        case 'GETMODEL':
                            this.setState('deviceInfo.productName', JSON.stringify(state), true);
                            break;

                        case 'GETINFO':
                            this.setState('deviceInfo.otherInfo', JSON.stringify(state), true);
                            break;

                        case 'GETCLASS':
                            this.setState('deviceInfo.class', parseInt(state), true);
                            break;

                        default:
                            this.log.info(`PJLink unsupported command '${command}'`);

                        */
                    }
                }
            }
            this.cmdWaiting = '';
            // the pause until the next command is no failure, a projector closes the connection itself after 30 s
            this.connection.setTimeout(Math.max(this.config.socketTimeout, 30000));
            this.clientSendData(); // try to send the next command in the buffer
        } catch (err) {
            this.errorHandler(err, 'onClientData');
        }
    }
    /* #endregion */

    /**********************************************************************************************
     * Methods related to projector queries
     **********************************************************************************************/
    /* #region projector queries */
    /**
     * Called to build the status query array
     */
    async buildStatusQueryInfo() {
        try {
            for (const query of queries) {
                const queryType = `queryType${query}`;
                const queryTypePwr = `queryOnlyPwr${query}`;
                switch (this.config[queryType]) {
                    case 1: // startup
                        if (this.config[queryTypePwr]) {
                            this.statusQueryInfo.startupPowered.push(query);
                        } else {
                            this.statusQueryInfo.startup.push(query);
                        }
                        break;

                    case 2: // short
                        if (this.config[queryTypePwr]) {
                            this.statusQueryInfo.shortPowered.push(query);
                        } else {
                            this.statusQueryInfo.short.push(query);
                        }
                        break;

                    case 3: // long
                        if (this.config[queryTypePwr]) {
                            this.statusQueryInfo.longPowered.push(query);
                        } else {
                            this.statusQueryInfo.long.push(query);
                        }
                        break;

                    default: // never and other
                        break;
                }
            }
            this.log.debug(`Ready building statusQueryInfo: ${JSON.stringify(this.statusQueryInfo)}`);
        } catch (err) {
            this.errorHandler(err, 'buildStatusQueryInfo');
        }
    }

    /**
     * check which status query has to be done
     *
     * @param {string} interval 'startup', 'short' or 'long'
     */
    doStatusQuery(interval) {
        try {
            this.log.debug(`PJLink requesting projector information for interval: '${interval}'`);
            if (interval === 'startup') {
                // only called on projector connected
                if (!this.firstRunDone) {
                    this.firstRunDone = true;
                    this.doQuery(this.statusQueryInfo.startup);
                }
            }
            if (interval === 'short') {
                // at first skip the cycles after power ON
                if (this.skippedShortCycles > 0) {
                    this.skippedShortCycles--;
                    this.log.debug(`PJLink skipping 'short' cycle no: ${this.skippedShortCycles}`);
                    return;
                }
                this.skippedShortCycles = -1; // set to expired
                // try to do the startupPowered queries
                if (!this.firstRunPowered && this.poweredOn) {
                    this.firstRunPowered = true;
                    this.doQuery(this.statusQueryInfo.startupPowered);
                }
                this.doQuery(this.statusQueryInfo.short);
                if (this.poweredOn) {
                    this.doQuery(this.statusQueryInfo.shortPowered);
                }
            }
            if (interval === 'long') {
                this.doQuery(this.statusQueryInfo.long);
                if (this.poweredOn) {
                    this.doQuery(this.statusQueryInfo.longPowered);
                }
            }
            this.clientSendData(); // try to send the next command in the buffer
        } catch (err) {
            this.errorHandler(err, 'doStatusQuery');
        }
    }

    /**
     * check which status query has to be done
     *
     * @param {object} queriesTodo a array with the queries which has to be done
     */
    doQuery(queriesTodo) {
        try {
            for (const code of queriesTodo) {
                // ['POWR', 'INPT', 'CLSS', 'AVMT', 'ERST', 'LAMP', 'INST', 'NAME', 'INF1', 'INF2', 'INFO']
                switch (code) {
                    case 'POWR':
                        this.teleBuf.push(`%1POWR ?\r`);
                        break;

                    case 'INPT':
                        //this.projector.getInput(this.pjlinkAnswerHandler.bind(this, 'GETINPUT'));
                        break;

                    case 'CLSS':
                        //this.projector.getClass(this.pjlinkAnswerHandler.bind(this, 'GETCLASS'));
                        break;

                    case 'AVMT':
                        //this.projector.getMute(this.pjlinkAnswerHandler.bind(this, 'GETMUTE'));
                        break;

                    case 'ERST':
                        //this.projector.getErrors(this.pjlinkAnswerHandler.bind(this, 'GETERRORS'));
                        break;

                    case 'LAMP':
                        //this.projector.getLamps(this.pjlinkAnswerHandler.bind(this, 'GETLAMPS'));
                        break;

                    case 'INST':
                        //this.projector.getInputs(this.pjlinkAnswerHandler.bind(this, 'GETINPUTS'));
                        break;

                    case 'NAME':
                        //this.projector.getName(this.pjlinkAnswerHandler.bind(this, 'GETNAME'));
                        break;

                    case 'INF1':
                        //this.projector.getManufacturer(this.pjlinkAnswerHandler.bind(this, 'GETMANUFACTURER'));
                        break;

                    case 'INF2':
                        //this.projector.getModel(this.pjlinkAnswerHandler.bind(this, 'GETMODEL'));
                        break;

                    case 'INFO':
                        //this.projector.getInfo(this.pjlinkAnswerHandler.bind(this, 'GETINFO'));
                        break;

                    default:
                        this.errorHandler(`Unknown query code '${code}'`, 'doStatusQuery');
                }
            }
        } catch (err) {
            this.errorHandler(err, 'doStatusQuery');
        }
    }

    /**
     * Called to refresh the projector status, main timer routine
     */
    getProjectorStatus() {
        try {
            if (this.connectionState !== 'READY') {
                return; // not connected, queued queries would later be sent before the authentication
            }
            this.doStatusQuery('short');
            // check wheter to do the long interval
            this.actStatusQryForInfo++;
            if (this.actStatusQryForInfo >= this.numStatusQryForInfo) {
                this.actStatusQryForInfo = 0;
                this.doStatusQuery('long');
            }
        } catch (err) {
            this.errorHandler(err, 'getProjectorStatus');
        }
    }

    /**
     * Called to turn the projector on or off depemding on its actual state
     */
    async projectorOnOff() {
        try {
            this.log.info(`PJLink power button pressed`);
            // first get the projector status
            const state = (await this.getStateAsync('powerStatus')) || { val: 0 };
            const powerStatus = state.val || 0;

            // reset power button status. Set as confirmed by hardware (ack = true)
            this.setState('power', false, true);

            if (powerStatus === 0) {
                this.log.info(`PJLink Projector is currently off. Trying to switch projector on`);
                //this.projector.powerOn();
                this.skippedShortCycles = this.config.skippedCyclesAfterPowerOn;
                this.log.debug(`PJLink now skipping ${this.skippedShortCycles} times the 'short' query cycle`);
                return;
            }
            if (powerStatus === 1) {
                this.log.info(`PJLink Projector is currently on. Trying to switch projector off`);
                //this.projector.powerOff();
                return;
            }
            // return if cooling or warming up
            if (powerStatus === 2) {
                this.log.info(`PJLink Projector is currently cooling down. Refuse to switch power`);
                return;
            }
            if (powerStatus === 3) {
                this.log.info(`PJLink Projector is currently warming up. Refuse to switch power`);
                return;
            }
        } catch (err) {
            this.errorHandler(err, 'projectorOnOff');
        }
    }

    /**
     * Called to set the mute status
     *
     * @param {number} status the mute status to set
     */
    async setMute(status) {
        try {
            this.log.info(`PJLink mute status changed to: ${status}`);
            //this.projector.setMute(status, this.pjlinkAnswerHandler.bind(this, 'ERROR'));
        } catch (err) {
            this.errorHandler(err, 'setMute');
        }
    }
    /* #endregion */

    /**********************************************************************************************
     * Methods related to telegram handling
     **********************************************************************************************/
    /* #region Telegram handling */
    /**
     * Called as answer function from pjlink functions
     *
     * @param {string} command called commands from PJLink to separate the value handling
     * @param {any} pjlinkValues normaly the err and the state from the PJLink function call
     */
    async pjlinkAnswerHandler(command, ...pjlinkValues) {
        try {
            // first look at the error state
            const error = pjlinkValues[0];
            let state;

            if (error) {
                switch (error.message) {
                    case 'Unavailable time':
                        if (!this.unavailableTime) {
                            this.unavailableTime = true;
                            this.log.warn(
                                `pjlinkAnswerHandler (command: ${command}), Projector is actualy unavailable. This is only logged once`,
                            );
                        }
                        break;

                    case 'Undefined command':
                    case 'Out of parameter':
                    case 'Authorization failed':
                    case 'Command reply mismatch':
                    case 'Not connected':
                        this.unavailableTime = false;
                        this.log.error(
                            `pjlinkAnswerHandler (command: ${command}), Projector send error: ${error.message}`,
                        );
                        break;

                    case 'Projector/Display failure':
                    default:
                        this.unavailableTime = true;
                        this.errorHandler(error, `pjlinkAnswerHandler (command: ${command})`);
                        // reset connection state
                        this.setState('info.connection', false, true);
                        // stop/restart timers
                        clearInterval(this.timers.statusDelay);
                        if (!this.timers.reconnectTimer) {
                            // Start reconnection only once
                            this.timers.reconnectTimer = this.setTimeout(
                                this.connectProjector.bind(this),
                                this.config.reconnectDelay,
                            );
                        }
                }
                return;
            }

            if (pjlinkValues.length > 1) {
                state = pjlinkValues[1];
                this.log.debug(`PJLink got answer from command: '${command}', value '${JSON.stringify(state)}'`);

                // reset unavailable time
                this.unavailableTime = false;

                // only if the reconnect timer is not cleared, this means, that the connection has been freshley established
                if (this.timers.reconnectTimer) {
                    this.log.info(`PJLink established connection to the projector`);

                    // get the status info on startup
                    this.doStatusQuery('startup');

                    // clear the reconnect mechanism
                    this.clearInterval(this.timers.reconnectTimer);
                    this.timers.reconnectTimer = undefined;

                    // start timer for status and information update
                    this.timers.statusDelay = this.setInterval(
                        this.getProjectorStatus.bind(this),
                        this.config.statusDelay,
                    );

                    // set connection state
                    this.setState('info.connection', true, true);
                }

                // now parse the return values
                let fan = 0;
                let lamp = 0;
                let temperature = 0;
                let cover = 0;
                let filter = 0;
                let other = 0;
                switch (command) {
                    case 'ERROR':
                        // only for error handling in callback.
                        break;

                    case 'GETPOWERSTATE':
                        this.setState('powerStatus', parseInt(state), true);
                        if (state == '1') {
                            this.poweredOn = true;
                            if (this.skippedShortCycles != -1) {
                                this.skippedShortCycles = this.config.skippedCyclesAfterPowerOn;
                            }
                        } else {
                            this.poweredOn = false;
                            this.skippedShortCycles = 0; // reset expired
                        }
                        break;

                    case 'GETINPUT':
                        this.setState('input', parseInt(state.code), true);
                        break;

                    case 'GETMUTE':
                        this.setState('videoMuteStatus', state.video, true);
                        this.setState('audioMuteStatus', state.audio, true);
                        this.setState('setMute', state.status, true); // new extended mute status
                        break;

                    case 'GETERRORS':
                        if (state) {
                            fan = state.fan === 'warning' ? 1 : state.fan === 'error' ? 3 : 0;
                            lamp = state.lamp === 'warning' ? 1 : state.lamp === 'error' ? 3 : 0;
                            temperature = state.temperature === 'warning' ? 1 : state.temperature === 'error' ? 3 : 0;
                            cover = state.cover === 'warning' ? 1 : state.cover === 'error' ? 3 : 0;
                            filter = state.filter === 'warning' ? 1 : state.filter === 'error' ? 3 : 0;
                            other = state.other === 'warning' ? 1 : state.other === 'error' ? 3 : 0;
                        }
                        this.setState('deviceInfo.fanErrorStatus', fan, true);
                        this.setState('deviceInfo.lampErrorStatus', lamp, true);
                        this.setState('deviceInfo.temperatureErrorStatus', temperature, true);
                        this.setState('deviceInfo.coverOpenStatus', cover, true);
                        this.setState('deviceInfo.filterErrorStatus', filter, true);
                        this.setState('deviceInfo.otherErrorStatus', other, true);
                        break;

                    case 'GETLAMPS':
                        this.setState(
                            'deviceInfo.lamps.lamp1Status',
                            parseInt(state[0].on === false ? '0' : '1'),
                            true,
                        );
                        this.setState('deviceInfo.lamps.lamp1Hours', parseInt(state[0].hours), true);

                        for (let lamps = 1; lamps < state.length; lamps++) {
                            const index = lamps + 1;
                            await this.extendObject(`deviceInfo.lamps.lamp${index}Status`, {
                                type: 'state',
                                common: {
                                    role: 'info.status',
                                    name: {
                                        en: `Status of lamp ${index}`,
                                        de: `Status der Lampe ${index}`,
                                        ru: `Статус лампы ${index}`,
                                        pt: `Estado da lâmpada ${index}`,
                                        nl: `Status van lamp ${index}`,
                                        fr: `État du feu ${index}`,
                                        it: `Stato della lampada ${index}`,
                                        es: `Estado de la lámpara ${index}`,
                                        pl: `Status lampy ${index}`,
                                        uk: `Статус лампи ${index}`,
                                        'zh-cn': `口粮${index}`,
                                    },
                                    type: 'number',
                                    states: {
                                        0: 'Off',
                                        1: 'On',
                                    },
                                    read: true,
                                    write: false,
                                    def: 0,
                                },
                                native: {},
                            });
                            await this.extendObject(`deviceInfo.lamps.lamp${index}Hours`, {
                                _id: 'deviceInfo.lamps.lamp1Hours',
                                type: 'state',
                                common: {
                                    role: 'value',
                                    name: {
                                        en: `Lighting time of lamp ${index}`,
                                        de: `Leuchtdauer der Lampe ${index}`,
                                        ru: `Время освещения лампы ${index}`,
                                        pt: `Tempo de iluminação da lâmpada ${index}`,
                                        nl: `Verlichtingstijd van lamp ${index}`,
                                        fr: `Temps d'éclairage de la lampe ${index}`,
                                        it: `Tempo di illuminazione della lampada ${index}`,
                                        es: `Tiempo de iluminación de la lámpara ${index}`,
                                        pl: `Czas świetlny lampy ${index}`,
                                        uk: `Час освітлення лампи ${index}`,
                                        'zh-cn': `A. 灯${index}`,
                                    },
                                    type: 'number',
                                    min: 0,
                                    max: 99999,
                                    read: true,
                                    write: false,
                                    def: 0,
                                },
                                native: {},
                            });
                            this.setState(
                                `deviceInfo.lamps.lamp${index}Status`,
                                parseInt(state[lamps].on === false ? '0' : '1'),
                                true,
                            );
                            this.setState(`deviceInfo.lamps.lamp${index}Hours`, parseInt(state[lamps].hours), true);
                        }
                        break;

                    case 'GETINPUTS':
                        this.setState('deviceInfo.inputsAvailable', JSON.stringify(state), true);
                        break;

                    case 'GETNAME':
                        this.setState('deviceInfo.projectorName', JSON.stringify(state), true);
                        break;

                    case 'GETMANUFACTURER':
                        this.setState('deviceInfo.projectorManufacturer', JSON.stringify(state), true);
                        break;

                    case 'GETMODEL':
                        this.setState('deviceInfo.productName', JSON.stringify(state), true);
                        break;

                    case 'GETINFO':
                        this.setState('deviceInfo.otherInfo', JSON.stringify(state), true);
                        break;

                    case 'GETCLASS':
                        this.setState('deviceInfo.class', parseInt(state), true);
                        break;

                    default:
                        this.log.info(`PJLink unsupported command '${command}'`);
                }
            }
        } catch (err) {
            this.errorHandler(err, 'pjlinkAnswerHandler');
        }
    }
    /* #endregion */

    /**********************************************************************************************
     * Methods related to instance events
     **********************************************************************************************/
    /* #region Instance events */
    /**
     * Is called if a subscribed state changes
     *
     * @param {string} id the id of the state with a change
     * @param {ioBroker.State | null | undefined} state the state object
     */
    onStateChange(id, state) {
        try {
            if (state) {
                if (state.ack) {
                    this.log.debug(`PJLink state ${id} changed: ${state.val} (ack = ${state.ack})`);
                } else {
                    this.log.info(`PJLink state ${id} changed: ${state.val} (ack = ${state.ack})`);
                }
                // The state was changed
                if (!state.ack) {
                    // only if the state is set manually
                    const onlyId = id.replace(`${this.namespace}.`, '');
                    switch (onlyId) {
                        case 'power':
                            //this.projectorOnOff();
                            break;
                        case 'input':
                            // the string value is parsed by the pjlink.inputCommand.
                            // For the future and Class 2 it is the preferred format because of e.g. input 3B
                            //// @ts-expect-error state.val can be null but isnt
                            //this.projector.setInput(state.val.toString());
                            break;
                        case 'setMute':
                            // @ts-expect-error state.val is surely a int at this point
                            this.setMute(parseInt(state.val));
                            break;
                    }
                }
            }
        } catch (err) {
            this.errorHandler(err, 'onStateChange');
        }
    }

    /**
     * Some message was sent to this instance over message box. Used by email, pushover, text2speech, ...
     * Using this method requires "common.messagebox" property to be set to true in io-package.json
     *
     * @param {ioBroker.Message} obj the message object
     */
    async onMessage(obj) {
        if (typeof obj === 'object') {
            if (obj.command === 'updateInputs') {
                this.log.debug(`updateInputs command gets: ${JSON.stringify(obj)}`);
                const state = (await this.getStateAsync('deviceInfo.inputsAvailable')) || { val: '' };
                const inputsAvailable = state.val || '';
                this.log.info(
                    `Set the following inputs in the native object "system.adapter.${this.namespace}": ${JSON.stringify(inputsAvailable)}`,
                );
                const instanceObject = await this.getForeignObjectAsync(`system.adapter.${this.namespace}`);
                try {
                    // @ts-expect-error expression works at this point
                    instanceObject.native.inputInfo = JSON.parse(inputsAvailable);
                } catch (err) {
                    this.errorHandler(err, 'onMessage (parse inputsAvailable)');
                }
                this.setForeignObject(`system.adapter.${this.namespace}`, instanceObject);
                if (obj.callback) {
                    this.sendTo(obj.from, obj.command, 'done', obj.callback);
                }
            }
            if (obj.command === 'setInstanceInputs') {
                if (obj.command === 'setInstanceInputs') {
                    this.log.debug(`setInstanceInputs command gets: ${JSON.stringify(obj)}`);
                    const inputObj = await this.getObjectAsync('input');
                    if (inputObj.common.min) {
                        delete inputObj.common.min;
                    }
                    if (inputObj.common.max) {
                        delete inputObj.common.max;
                    }
                    inputObj.common.states = {};
                    for (const i in this.config.inputInfo) {
                        const inputCode = this.config.inputInfo[i].code;
                        const inputName = this.config.inputInfo[i].name;
                        Object.assign(inputObj.common.states, { [inputCode]: inputName });
                    }
                    this.log.info(
                        `setInstanceInputs command sets inputs common to: ${JSON.stringify(inputObj.common)}`,
                    );
                    await this.extendObject('input', inputObj);
                    if (obj.callback) {
                        this.sendTo(obj.from, obj.command, 'done', obj.callback);
                    }
                }
            }
            if (obj.command === 'resetInstanceInputs') {
                if (obj.command === 'resetInstanceInputs') {
                    this.log.debug(`resetInstanceInputs command gets: ${JSON.stringify(obj)}`);
                    const inputObj = await this.getObjectAsync('input');
                    if (inputObj.common.states) {
                        delete inputObj.common.states;
                    }
                    inputObj.common.min = 11;
                    inputObj.common.max = 59;
                    this.log.info(
                        `resetInstanceInputs command sets inputs common to: ${JSON.stringify(inputObj.common)}`,
                    );
                    await this.extendObject('input', inputObj);
                    if (obj.callback) {
                        this.sendTo(obj.from, obj.command, 'done', obj.callback);
                    }
                }
            }
        }
    }

    /**
     * Called on error situations and from catch blocks
     *
     * @param {any} err the error occured
     * @param {string} module module name in which the error occured
     */
    errorHandler(err, module = '') {
        this.log.error(`PJLink error in method: [${module}] error: ${err.message}, stack: ${err.stack}`);
    }

    /**
     * Is called when adapter shuts down - callback has to be called under any circumstances!
     *
     * @param {() => void} callback the callback which must be called under any circumstances
     */
    onUnload(callback) {
        try {
            // End the PJLink connection
            //this.projector.disconnect();

            // Here you must clear all timeouts or intervals that may still be active
            clearInterval(this.timers.statusDelay);
            clearInterval(this.timers.reconnectDelay);

            // Reset the connection indicator
            this.setState('info.connection', false, true);

            callback();
            // eslint-disable-next-line @typescript-eslint/no-unused-vars
        } catch (e) {
            callback();
        }
    }
    /* #endregion */

    /**********************************************************************************************
     * Other methods
     **********************************************************************************************/
    /* #region Other methods */
    /**
     * Calculate the digest for the Class 1 authentication process
     *
     * @returns {string} the calculated digest
     */
    calcClass1Digest() {
        var md5 = crypto.createHash('md5');
        md5.setEncoding('hex');
        md5.write(this.projectorRandom4);
        md5.end(this.config.password);
        return md5.read();
    }
    /**
     * Calculate the digest for the Class 2 authentication process
     *
     * @returns {string} the calculated digest
     */
    calcClass2Digest() {
        let xorValue = this.xor(this.projectorRandom16, this.controllerRandom16);
        return crypto.createHash('sha256').update(`${xorValue}${this.config.password}`).digest('hex');
    }
    /**
     * Calculate xor value of 2 strings in hex format. Used for Class 2 authentication process
     *
     * @param {string} hex1 first string in hex format to xor with
     * @param {string} hex2 second string in hex format
     * @returns {string} the calculated digest
     */
    xor(hex1, hex2) {
        const buf1 = Buffer.from(hex1, 'hex');
        const buf2 = Buffer.from(hex2, 'hex');
        const bufResult = buf1.map((b, i) => b ^ buf2[i]);
        // @ts-expect-error the fuction exists in real life, but the typescript definition is missing. So we ignore the error here
        return bufResult.toString('hex'); // return as hex string
    }
    /* #endregion */
}

if (require.main !== module) {
    // Export the constructor in compact mode
    /**
     * @param {Partial<utils.AdapterOptions>} [options] Options from js-controller
     */
    module.exports = options => {
        'use strict';
        new Pjlink(options);
    };
} else {
    // otherwise start the instance directly
    new Pjlink();
}
