const { Pool } = require('pg');
const { v4: uuidv4 } = require('uuid');
const { callOpenAI } = require('../utils/utils');
const fs = require('fs'); // Added fs
const path = require('path'); // Added path

class CschemaPopulatorService {
    // Define dbConfig within the class or read from env/config
    static dbConfig = {
        user: 'postgres',
        password: '0753', // Consider using environment variables for sensitive data
        host: 'localhost',
        port: 5432,
        database: 'msystem'
    };

    constructor(llmConfig = {}) { // Removed dbConfig from constructor args
        this.pool = new Pool(CschemaPopulatorService.dbConfig); // Use static config
        this.llmConfig = llmConfig;
        this.mappings = {
            elementumCodes: {}, // name -> code
            elementumIds: {},   // code -> uuid
            propertyCodes: {},  // fullKey (elemName.propKey) -> code
            propertyIds: {},    // fullKey (elemName.propKey) -> uuid
            sourceCodes: {},    // name -> code
            sourceIds: {},      // code -> uuid
            roleCodes: {},      // name -> code
            roleIds: {},        // code -> uuid
            predicateIds: {},   // Tracks generated predicate UUIDs for validation
        };
        this.typeNotationMap = {
            's': 'STRING',
            'i': 'INTEGER',
            'f': 'FLOAT',
            'b': 'BOOLEAN',
            'd': 'DATE',
            'a': 'ARRAY',
        };
        
        // This regex is critical for property mapping extraction
        // Format: <srcElem.srcProp>(opType:{"optional":"json"})<tgtElem.tgtProp>
        // Captures: 1=srcElem, 2=srcProp, 3=opType, 4=jsonLogic(optional), 5=tgtElem, 6=tgtProp
        this.propMappingRegex = /^<([^\s.,<>()[\]]+)\.([^>]+)>\s*\(([tvin])(?::(.+?))?\)\s*<([^\s.,<>()[\]]+)\.([^>]+)>$/;
        
        // Debug the regex during initialization
        console.log(`[Populator Constructor] Initializing with property mapping regex: ${this.propMappingRegex}`);
        
        // Test regex on sample patterns
        const testPatterns = [
            '<a.α>(t:{"type":"DIRECT"})<e.τ>',
            '<a.ג>(v:{"operation":"CHECK_VALID_DEPENDENT","params":{"total_count":"a.ε"}})<a.ג>',
            '<c.ο>(i:{})<l.ο>',
            '<e.χ>(t:{"type":"SET","value":"active"})<e.χ>'
        ];
        
        console.log('[Populator Constructor] Testing regex pattern on sample mappings:');
        for (const pattern of testPatterns) {
            const match = pattern.match(this.propMappingRegex);
            if (match) {
                console.log(`  Success: "${pattern}" => [${match[1]}.${match[2]}](${match[3]}${match[4] ? ':' + match[4].substring(0, 20) + '...' : ''})[${match[5]}.${match[6]}]`);
            } else {
                console.error(`  FAILURE: "${pattern}" does not match regex!`);
            }
        }
        
        this.transactionAborted = false; // Initialize flag

        // Prefer CSCHEMA text supplied by the caller (e.g. the per-project deploy
        // path passes the project's own schema_text as `cschemaContent`). Only fall
        // back to the bundled demo file when no content was provided, so standalone
        // scripts that rely on the file continue to work.
        if (typeof llmConfig.cschemaContent === 'string' && llmConfig.cschemaContent.trim()) {
            this.cschemaContent = llmConfig.cschemaContent;
            console.log(`[Populator Constructor] Using provided cschemaContent (length: ${this.cschemaContent.length}).`);
        } else {
            try {
                const cschemaPath = path.join(__dirname, '..', 'data', 'cschema.txt'); // Adjusted path
                console.log(`[Populator Constructor] No cschemaContent provided; reading schema from: ${cschemaPath}`);
                this.cschemaContent = fs.readFileSync(cschemaPath, 'utf-8');
                console.log('[Populator Constructor] Schema content loaded.');
            } catch (error) {
                console.error('[Populator Constructor] FATAL: Could not read cschema.txt:', error);
                throw new Error(`Failed to initialize CschemaPopulatorService: ${error.message}`); // Prevent instantiation if schema fails to load
            }
        }
    }

    /**
     * Populates the database using the internally stored CSCHEMA text.
     * Orchestrates dictionary parsing, entity parsing, and database insertion.
     * @returns {Promise<object>} - Result object indicating success or failure.
     */
    async run() { // Renamed from populate, removed cschemaText argument
        if (!this.cschemaContent) {
             throw new Error('CSCHEMA content not loaded during initialization.');
        }

        const client = await this.pool.connect();
        console.log('[Populator] Database client connected.');
        this.transactionAborted = false; // Reset flag for this run

        try {
            await client.query('BEGIN');
            console.log('[Populator] Transaction started.');

            // Reset mappings for this run
            this.resetMappings();

            // --- 1. Parse Dictionaries --- 
            console.log(`[Populator] Parsing dictionaries...`);
            this.parseDictionaries(this.cschemaContent); // Use internal content
            console.log(`[Populator] Parsed ${Object.keys(this.mappings.elementumCodes).length} elementums, ${Object.keys(this.mappings.propertyCodes).length} properties, ${Object.keys(this.mappings.sourceCodes).length} sources, ${Object.keys(this.mappings.roleCodes).length} roles.`);
            console.debug("[Populator] Mappings after dictionary parse:", JSON.stringify(this.mappings, null, 2));
            console.debug('[Populator] Final propertyCodes map:', JSON.stringify(this.mappings.propertyCodes, null, 2));

            // --- 2. Generate IDs and Initial Inserts --- 
            await this.wrapInsertionStep(client, 'Sources', () => this.insertSources(client));
            await this.wrapInsertionStep(client, 'Roles', () => this.insertRoles(client));

            // --- 3. Parse Main Body and Insert Core Entities --- 
            console.log('[Populator] Parsing main CSCHEMA body...');
            const parsedEntities = this.parseCschemaBody(this.cschemaContent); // Use internal content

            // Wrap each major insertion step
            await this.wrapInsertionStep(client, 'Elementums', () => this.insertElementums(client, parsedEntities.elementums));
            console.log('[DEBUG] Elementum IDs after insertElementums:', JSON.stringify(this.mappings.elementumIds)); // DEBUG
            await this.wrapInsertionStep(client, 'Properties', () => this.insertProperties(client, parsedEntities.properties));
            console.log('[DEBUG] Property IDs after insertProperties:', JSON.stringify(this.mappings.propertyIds)); // DEBUG
            await this.wrapInsertionStep(client, 'Dependencies', () => this.insertDependencies(client, parsedEntities.dependencies));
            await this.wrapInsertionStep(client, 'Predicates and Validations', () => this.insertPredicatesAndValidations(client, parsedEntities.validations));
            await this.wrapInsertionStep(client, 'Access Grants', () => this.insertAccessGrants(client, parsedEntities.accessGrants));
            await this.wrapInsertionStep(client, 'Webhooks', () => this.insertWebhooks(client, parsedEntities.webhooks));
            await this.wrapInsertionStep(client, 'Praxis Mappings', () => this.insertPraxisMappings(client, parsedEntities.praxisMappings));
            await this.wrapInsertionStep(client, 'Cyclo Workflows', () => this.insertCycloWorkflows(client, parsedEntities.cycloWorkflows));

            // --- Log Summary Counts --- 
            console.log('[Populator] --- Insertion Summary --- ');
            console.log(`  Elementums: ${parsedEntities.elementums.length}`);
            console.log(`  Properties: ${parsedEntities.properties.length}`);
            console.log(`  Dependencies: ${parsedEntities.dependencies.length}`);
            console.log(`  Validations Parsed (includes Conditions/Triggers): ${parsedEntities.validations.length}`);
            console.log(`  Access Grants Parsed: ${parsedEntities.accessGrants.length}`);
            console.log(`  Webhooks: ${parsedEntities.webhooks.length}`);
            console.log(`  Praxis Mappings: ${parsedEntities.praxisMappings.length}`);
            console.log(`  Cyclo Workflows: ${parsedEntities.cycloWorkflows.length}`);
            console.log('[Populator] ------------------------- ');

            // DEBUG: Log crucial mappings right before commit decision
            console.log('[DEBUG] Final Mappings Check Before Commit:');
            console.log('[DEBUG]   Elementum IDs:', JSON.stringify(this.mappings.elementumIds));
            console.log('[DEBUG]   Property IDs:', JSON.stringify(this.mappings.propertyIds));
            console.log('[DEBUG]   Source IDs:', JSON.stringify(this.mappings.sourceIds));
            console.log('[DEBUG]   Role IDs:', JSON.stringify(this.mappings.roleIds));
            console.log(`[DEBUG]   Transaction Aborted Flag: ${this.transactionAborted}`);

            // Only commit if the transaction wasn't aborted
            if (!this.transactionAborted) {
                 await client.query('COMMIT');
                 console.log('[Populator] Transaction committed successfully.');
                 return { success: true, message: 'Database populated successfully from CSCHEMA.' };
            } else {
                console.warn('[Populator] Transaction was previously aborted during insertions. Rolling back explicitly (though likely already rolled back by DB).');
                 // Attempt rollback for safety, even if it might fail due to prior abort
                 try { await client.query('ROLLBACK'); } catch (rbError) { 
                     // Ignore rollback error if it's due to already being aborted (code 25P02)
                     if (rbError.code !== '25P02') {
                         console.error('[Populator] Error during explicit rollback attempt:', rbError);
                     } else {
                         console.log('[Populator] Confirmed transaction was already aborted before explicit ROLLBACK.');
                     }
                 }
                 // Throw a new error indicating the overall failure
                 throw new Error('Transaction aborted due to errors during insertion steps. Population failed.');
            }

        } catch (error) {
             // Catch errors thrown from wrapInsertionStep or initial parsing/connection issues
             console.error('[Populator] Caught error in main execution block. Ensuring rollback.', error.message);
             if (!this.transactionAborted) { // Check if rollback is needed (might have occurred before error was caught here)
                console.log('[Populator] Transaction not marked as aborted yet, attempting explicit rollback...')
                try {
                    await client.query('ROLLBACK');
                    console.log('[Populator] Transaction rolled back successfully after catching error.');
                 } catch (rollbackError) {
                     // Ignore rollback error if it's due to already being aborted (code 25P02)
                     if (rollbackError.code !== '25P02') {
                         console.error('[Populator] Error during rollback after catching error:', rollbackError);
                     } else {
                         console.log('[Populator] Transaction was already aborted before catching error and attempting rollback.');
                     }
                 }
             } else {
                 console.log('[Populator] Transaction was already marked as aborted when error reached main catch block.');
                 // Attempt rollback anyway, just in case the flag logic had an issue, ignoring 25P02
                 try { await client.query('ROLLBACK'); } catch (rbError) { 
                     if (rbError.code !== '25P02') { console.error('[Populator] Error during final rollback attempt:', rbError); }
                 }
             }
             // Ensure consistent error reporting from the main populate function
             throw new Error(`Failed to populate database: ${error.message || 'Unknown error'}`);

        } finally {
            client.release();
            console.log('[Populator] Database client released.');
            // Close the pool if the service instance is single-use
            // await this.pool.end(); 
            // console.log('[Populator] Pool ended.');
        }
    }

    // Helper function to wrap insertion steps with error handling
    async wrapInsertionStep(client, stepName, insertFunction) {
        // Check the flag *before* attempting the step
        if (this.transactionAborted) {
            console.warn(`[Populator] Skipping ${stepName} because transaction was already marked as aborted.`);
            return; // Stop processing this step
        }
        console.log(`[Populator] Inserting ${stepName}...`);
        try {
            await insertFunction(); // Execute the actual insertion logic
            console.log(`[Populator] Successfully inserted ${stepName}.`);
        } catch (error) {
            // If an error occurs during this step:
            console.error(`[Populator] <<<< ERROR occurred during ${stepName} insertion >>>>`, error.message); // Log clearly
            console.error('[Populator] Marking transaction as aborted.');
            this.transactionAborted = true; // Set the flag
            throw error; // Re-throw the error to be caught by the main populate() catch block
        }
    }

    resetMappings() {
         this.mappings = {
            elementumCodes: {}, elementumIds: {},
            propertyCodes: {}, propertyIds: {},
            sourceCodes: {}, sourceIds: {},
            roleCodes: {}, roleIds: {},
            predicateIds: {},
        };
    }

    // --- Parsing Methods ---

    /**
     * Parses the dictionary sections (# Elementum Dictionary, # Property Dictionary, etc.)
     * Uses a line-by-line state machine approach.
     * Populates this.mappings.elementumCodes, propertyCodes, sourceCodes, roleCodes.
     * Expected format:
     * # Elementum Dictionary | # Property Dictionary | # Source Dictionary | # Role Dictionary
     * # <code> - <Name>        | # <code>(<type>) - <Name> | # <code> - <Name>     | # <code> - <Name>
     * ... entries ...
     */
    parseDictionaries(cschemaText) {
        const lines = cschemaText.split('\n');
        this.resetMappings(); 
        console.log('[Dictionary Parser] Starting dictionary parsing...');

        let currentDictType = null; // Tracks current dictionary type (ELEMENTUM, PROPERTY, SOURCE, ROLE)
        // Regex to identify dictionary header lines (e.g., "# Elementum Dictionary")
        const dictHeaderRegex = /^#\s*(Elementum|Property|Source|Role)\s*Dictionary/i;
        // Original Regex for simple "# code - Name" format (Elementum, Source, Role)
        // Captures: 1=code, 3=name
        const simpleEntryRegex = /^#\s*([^\s(]+)(?:\(([^)]+)\))?\s*-\s*(.+)/;
        // New Regex for Property format, more precise for code vs type
        // Captures: 1=code, 2=full_type_notation (e.g., [(s)], (s)), 3=required_marker, 4=name
        const propertyEntryRegex = /^#\s*([^\s(\[]+)(?:\s*(\(\[[^\]+]+\]|\[[^\]]+\]|\([^\)]+\)))?(!?)\s*-\s*(.+)/;
        // Regex to identify the start of main content sections (e.g., "# Elementums")
        const sectionHeaderRegex = /^#\s*(Elementums|Property Mappings|Predicates and Validations|Access Grants|Webhooks|Cyclo Workflows)/i;

        console.log('[Dictionary Parser] Processing each line with the following regexes:');
        console.log(`  Dictionary header regex: ${dictHeaderRegex}`);
        console.log(`  Simple entry regex: ${simpleEntryRegex}`);
        console.log(`  Property entry regex: ${propertyEntryRegex}`);
        console.log(`  Section header regex: ${sectionHeaderRegex}`);

        let propertyCount = 0;
        
        for (const line of lines) {
            const trimmedLine = line.trim();
            if (!trimmedLine) continue;

            // Check for Dictionary headers
            const dictHeaderMatch = trimmedLine.match(dictHeaderRegex);
            if (dictHeaderMatch) {
                currentDictType = dictHeaderMatch[1].toUpperCase();
                console.log(`[Dictionary Parser] Entered dictionary section: ${currentDictType}`);
                continue;
            }

            // Check for main section headers (these terminate dictionary processing)
            const sectionHeaderMatch = trimmedLine.match(sectionHeaderRegex);
             if (sectionHeaderMatch) { // Fixed variable name from previous attempt
                 if (currentDictType) {
                    console.log(`[Dictionary Parser] Exiting dictionary section ${currentDictType} due to main section header: ${trimmedLine}`);
                 }
                 currentDictType = null; // Stop dictionary processing
                 continue; // <<< --- ADD THIS LINE --- >>> Ensures we move to the next line and let parseCschemaBody handle it.
                 // Let parseCschemaBody handle this line
            }

            // If inside a dictionary section, try to parse entry
            if (currentDictType) {
                if (!trimmedLine.startsWith('#')) { // Expect entries to start with #
                    console.debug(`[Dictionary Parser] Skipping line in ${currentDictType} section (doesn't start with #): ${trimmedLine}`); // DEBUG
                    continue;
                }

                let entryMatch;
                let codeTrimmed, nameTrimmed;

                // Use the appropriate regex based on the dictionary type
                if (currentDictType === 'PROPERTY') {
                    entryMatch = trimmedLine.match(propertyEntryRegex);
                    if (entryMatch) {
                        // Groups from new regex: 1=code, 2=full_type_notation, 3=req_marker, 4=name
                        const [, capturedCode, capturedFullType, capturedRequiredMarker, capturedName] = entryMatch;
                        codeTrimmed = capturedCode.trim();
                        // Property names are bare identifiers; any '#' in the captured
                        // name is a trailing glossary comment (e.g. "discount_amount
                        // # Used by: RepairOrder, Invoice"). Strip it so it never leaks
                        // into the stored property key / instance_schema.
                        nameTrimmed = capturedName.split('#')[0].trim();
                        
                        // Extract just the type characters from capturedFullType (e.g., from '[(s)]' get 's', from '(s)' get 's')
                        let typeChars = '';
                        let isArrayType = false;
                        if (capturedFullType) {
                            if (capturedFullType.startsWith('([') && capturedFullType.endsWith(')]')) { // e.g. [(s)]
                                typeChars = capturedFullType.substring(2, capturedFullType.length - 2);
                                isArrayType = true;
                            } else if (capturedFullType.startsWith('[') && capturedFullType.endsWith(']')) { // e.g. [s]
                                typeChars = capturedFullType.substring(1, capturedFullType.length - 1);
                                isArrayType = true;
                            } else if (capturedFullType.startsWith('(') && capturedFullType.endsWith(')')) { // e.g. (s)
                                typeChars = capturedFullType.substring(1, capturedFullType.length - 1);
                            }
                        }
                        const typeInfo = isArrayType ? `[${typeChars}]` : typeChars;
                        
                        propertyCount++;
                        console.log(`[Dictionary Parser] Parsed property #${propertyCount}: code="${codeTrimmed}", name="${nameTrimmed}", type="${typeInfo}" (raw type: '${capturedFullType}'), required="${capturedRequiredMarker ? 'yes' : 'no'}"`);

                        this.mappings.propertyCodes[codeTrimmed] = nameTrimmed; 
                        console.debug(`[Dictionary Parser] Added PROPERTY mapping: code="${codeTrimmed}" (char code: ${codeTrimmed.charCodeAt(0)}) -> name="${nameTrimmed}"`);

                        if (codeTrimmed === 'Щ') { // Exact match for uppercase Щ
                            console.log(`[Dictionary Parser] CRITICAL (Property Dict): Found '${codeTrimmed}' (char code: ${codeTrimmed.charCodeAt(0)}) mapped to "${nameTrimmed}". Stored type: "${typeInfo}"`);
                            console.log(`[Dictionary Parser] After adding, propertyCodes['${codeTrimmed}'] = "${this.mappings.propertyCodes[codeTrimmed]}"`);
                        }
                    } else {
                        // Try the simple regex as fallback for properties
                        console.log(`[Dictionary Parser] Property regex failed for line: "${trimmedLine}". Trying simple regex as fallback.`);
                        entryMatch = trimmedLine.match(simpleEntryRegex);
                        if (entryMatch) {
                            const [, code, , name] = entryMatch;
                            codeTrimmed = code.trim();
                            // Strip any trailing glossary comment (see primary path).
                            nameTrimmed = name.split('#')[0].trim();
                            
                            propertyCount++;
                            console.log(`[Dictionary Parser] Parsed property #${propertyCount} using fallback regex: code="${codeTrimmed}", name="${nameTrimmed}"`);
                        } else {
                            console.warn(`[Dictionary Parser] Failed to parse property entry: "${trimmedLine}"`);
                        }
                    }
                } else { // For ELEMENTUM, SOURCE, ROLE
                    entryMatch = trimmedLine.match(simpleEntryRegex);
                    if (entryMatch) {
                         // Extract using simpleEntryRegex groups: 1=code, 3=name
                        const [, code, , name] = entryMatch; // Group 2 (type) is ignored here
                        codeTrimmed = code.trim();
                        nameTrimmed = name.trim();
                    }
                }

                if (entryMatch) {
                    // Process the matched entry
                    console.log(`[Dictionary Parser] Matched entry in ${currentDictType}: code=${codeTrimmed}, name=${nameTrimmed}`);
                    switch (currentDictType) {
                        case 'ELEMENTUM':
                            this.mappings.elementumCodes[nameTrimmed] = codeTrimmed; // Map: Name -> Code
                            console.debug(`[Dictionary Parser] Added ELEMENTUM mapping: ${nameTrimmed} -> ${codeTrimmed}`); // DEBUG
                            break;
                        case 'PROPERTY':
                            // Use codeTrimmed directly without forcing to lowercase
                            this.mappings.propertyCodes[codeTrimmed] = nameTrimmed; 
                            console.debug(`[Dictionary Parser] Added PROPERTY mapping: code="${codeTrimmed}" (char code: ${codeTrimmed.charCodeAt(0)}) -> name="${nameTrimmed}"`);

                            if (codeTrimmed === 'Щ') { // Check for Щ, case-insensitive for logging
                                console.log(`[Dictionary Parser] CRITICAL (Property Dict): Found '${codeTrimmed}' (char code: ${codeTrimmed.charCodeAt(0)}) mapped to "${nameTrimmed}"`);
                                console.log(`[Dictionary Parser] After adding, propertyCodes['${codeTrimmed}'] = "${this.mappings.propertyCodes[codeTrimmed]}"`);
                            }
                            break;
                        case 'SOURCE':
                            this.mappings.sourceCodes[nameTrimmed] = codeTrimmed; // Map: Name -> Code
                            console.debug(`[Dictionary Parser] Added SOURCE mapping: ${nameTrimmed} -> ${codeTrimmed}`); // DEBUG
                            break;
                        case 'ROLE':
                            this.mappings.roleCodes[nameTrimmed] = codeTrimmed; // Map: Name -> Code
                            console.debug(`[Dictionary Parser] Added ROLE mapping: ${nameTrimmed} -> ${codeTrimmed}`); // DEBUG
                            break;
                    }
                }
                // else: Line started with # but didn't match the expected format for this dictionary type
                 else { // DEBUG: Log lines starting with # but not matching entry regex
                    console.debug(`[Dictionary Parser] Skipping non-entry line in ${currentDictType} section: ${trimmedLine}`);
                 }
            }
            // Else: Not in a dictionary section, ignore line (handled by parseCschemaBody)
             else { // DEBUG: Log lines skipped because not currently in a dictionary section
                console.debug(`[Dictionary Parser] Skipping line (not in a dictionary section): ${trimmedLine}`);
             }
        } 

        console.log('[Populator] Dictionary parsing loop finished.');
        console.log(`[Populator] Final dictionary counts: ${Object.keys(this.mappings.elementumCodes).length} elementums, ${Object.keys(this.mappings.propertyCodes).length} properties, ${Object.keys(this.mappings.sourceCodes).length} sources, ${Object.keys(this.mappings.roleCodes).length} roles.`);
        
        console.log('[Populator] Property Codes Sample:');
        const propEntries = Object.entries(this.mappings.propertyCodes);
        if (propEntries.length > 0) {
            const sampleEntries = propEntries.slice(0, Math.min(10, propEntries.length));
            for (const [code, name] of sampleEntries) {
                console.log(`  Property Code: "${code}" -> Name: "${name}"`);
            }
            console.log(`  ... plus ${Math.max(0, propEntries.length - 10)} more entries`);
        } else {
            console.warn('[Populator] No property codes were parsed!');
        }

        // Build reverse mappings for easier lookup later
        this.mappings.elementumNames = this.invertMap(this.mappings.elementumCodes); // Map: Code -> Name
        this.mappings.propertyNames = this.invertMap(this.mappings.propertyCodes); // Map: Name -> Code (NOTE: This seems reversed vs usage? Check logic)
        this.mappings.sourceNames = this.invertMap(this.mappings.sourceCodes); // Map: Code -> Name
        this.mappings.roleNames = this.invertMap(this.mappings.roleCodes); // Map: Code -> Name
    }

    /**
     * Inverts a key-value map.
     * @param {object} map - The map to invert.
     * @returns {object} The inverted map.
     */
    invertMap(map) {
        const inverted = {};
        for (const key in map) {
            inverted[map[key]] = key;
        }
        return inverted;
    }

    /**
     * Parses the main sections (# Elementums, # Property Mappings, etc.) after dictionaries.
     * Uses a state machine based on the current section header.
     * Populates parsedEntities object with structured data for insertion.
     */
    parseCschemaBody(cschemaText) {
        const parsedEntities = {
            elementums: [], properties: [], dependencies: [],
            validations: [], accessGrants: [], webhooks: [],
            praxisMappings: [], cycloWorkflows: []
        };
        const lines = cschemaText.split('\n');
        let currentElementumData = null; // Holds data for the elementum currently being parsed
        let parsingSection = 'NONE'; // Current section state (ELEMENTUM, MAPPINGS, etc.)
        
        // Regex to find main section headers (e.g., "# Elementums")
        const sectionHeaderRegex = /^#\s*(Elementums|Property Mappings|Predicates and Validations|Access Grants|Webhooks|Cyclo Workflows)/i;
        
        // --- Elementum Section Regexes ---
        // Regex for elementum definition line. Format: `<type_notation><elem_code>,<source_code>` 
        // Examples: ";z,I1" (META), "s;,I1" (STRUCTURAL), "e/,I1" (COMPOSITE)
        // Captures: 1=type_notation+elem_code (e.g., ";z", "s;", "e/"), 2=source_code (e.g., "I1")
        // Unicode-aware: elementum codes can be any single letter (Latin, Greek, Cyrillic, etc.)
        const elemDefRegex = /^(\S;|;\S|\S\/)\s*,\s*([a-zA-Z0-9]+)$/;
        // Captures: 1=DIRECT_DEPS, 2=INVERSE_DEPS, 3=BIDIRECTIONAL_DEPS, 4=PROPAGATIONS
        const depsRegex = /^{([^;]*)?;([^;]*)?;?([^}]*)?}\s*{([^}]*)}\s*$/;
        // Regex to identify a potential property line (starts with non-#, non-whitespace)
        const propsRegex = /^(?!#)\s*\S+/;
        // Regex to parse individual properties on a property line. Format: `<code>(<type>)` or `<code>[<array_type>]`
        // Examples: "♦(s)", "♏(i)", "Щ[(s)]", "prop[N(t)]"
        // Captures: 1=code, 2=array type in brackets, 3=standard type, 4=simple array type, 5=required marker
        const propEntryRegex = /(\S+?)(?:\(\[([^)]+)\]\)|\(([^)]+)\)|\[(.*?)\])(!?)(\s+|$)/g;
        
        // --- Validation Section Regex ---
        // Format: `([<type_char>:]<elem_code>,<prop_code>,<operator>,<right_operand>,"<error_message>")`
        // Example: `(V:z,♦,=,S_CORP,"Invalid Type")` or `(c,✉,M,..."msg")`
        // Captures: 1=type_char(opt), 2=elem_code, 3=prop_code, 4=op_notation, 5=right_operand, 6=error_message
        // op_notation supports symbolic (<=, >=, !=, <, >, =) AND word operators (IN, REGEX).
        // right_operand supports a quoted literal (which may contain commas, e.g. regex "{1,64}"
        // or a pipe-delimited enum) OR a bare comma-free token (property code / number).
        const validationRegex = /^\(\s*(?:([VCT]):)?([^\s.,<>()[\]]+)\s*,\s*(\S+)\s*,\s*(<=?|>=?|!=?|=|IN|REGEX|M|!C)\s*,\s*("(?:[^"\\]|\\.)*"|[^,]+?)\s*,\s*"(.*)"\s*\)/; 
        
        // --- Access Grant Section Regex ---
        // Format: `(<role_code>[<perms>]<elem_code>)` repeated on a single line
        // Example: "(1[RWAD]z)(1[R]k)(4[W]e)..." (also accepts C/U shorthands mapped to WRITE)
        // Captures (per match): 1=role_code, 2=permissions_string, 3=elem_code
        const accessGrantRegex = /\(\s*(\d+)\s*\[([RWADCU]+)\]\s*([^\s()[\]]+)\s*\)/g;

        // --- Webhook Section Regex ---
        // Format: `(<elem_code>,"<url>",[<events>])`
        // Example: `(e,"http://...",[CUD])`
        // Captures: 1=elem_code, 2=url, 3=events_string
        const webhookRegex = /^\(\s*([^\s.,<>()[\]]+)\s*,\s*"(.*)"\s*,\s*\[(.*)\]\s*\)$/;

        // --- Cyclo Workflow Section Regex ---
        // Format: `([<step1>,<step2>,...])` where steps are like property mappings
        // Example: `([<s.㊰>(t)<e.☦>],[<o.❤>(t)<e.☦>])`
        // Captures: 1=steps_string
        const cycloWorkflowRegex = /^\(\[(.*)\]\)$/;

        // Loop through lines, starting parsing only after the first section header is found
        let pendingCycloName = null;
        for (const line of lines) {
            const trimmedLine = line.trim();
            if (!trimmedLine) continue; 

            // Find the first section header to start processing
            if (parsingSection === 'NONE') {
                const sectionMatch = trimmedLine.match(sectionHeaderRegex);
                if (sectionMatch) {
                    // Set initial section based on header
                    const sectionName = sectionMatch[1].toUpperCase().replace(/\s+/g, '');
                    if (sectionName === 'ELEMENTUMS') parsingSection = 'ELEMENTUM';
                    else if (sectionName === 'PROPERTYMAPPINGS') parsingSection = 'MAPPINGS';
                    else if (sectionName === 'PREDICATESANDVALIDATIONS') parsingSection = 'VALIDATIONS';
                    else if (sectionName === 'ACCESSGRANTS') parsingSection = 'GRANTS';
                    else if (sectionName === 'WEBHOOKS') parsingSection = 'WEBHOOKS';
                    else if (sectionName === 'CYCLOWORKFLOWS') parsingSection = 'CYCLOS';
                    console.log(`[Parser] Switched to section: ${parsingSection}`);
                    continue; 
                } else {
                    // Skip lines before the first section header
                    continue;
                }
            }

            // --- Inside a known section --- 
            
            // Check for switching to a new section
            const sectionMatch = trimmedLine.match(sectionHeaderRegex);
            if (sectionMatch) {
                 // Set new section state based on header
                 const sectionName = sectionMatch[1].toUpperCase().replace(/\s+/g, '');
                 if (sectionName === 'ELEMENTUMS') parsingSection = 'ELEMENTUM';
                 else if (sectionName === 'PROPERTYMAPPINGS') parsingSection = 'MAPPINGS';
                 else if (sectionName === 'PREDICATESANDVALIDATIONS') parsingSection = 'VALIDATIONS';
                 else if (sectionName === 'ACCESSGRANTS') parsingSection = 'GRANTS';
                 else if (sectionName === 'WEBHOOKS') parsingSection = 'WEBHOOKS';
                 else if (sectionName === 'CYCLOWORKFLOWS') parsingSection = 'CYCLOS';
                 else parsingSection = 'NONE'; // Fallback, should not happen
                 currentElementumData = null; // Reset context
                 console.log(`[Parser] Switched to section: ${parsingSection}`);
                 // Check if there's inline content after header (e.g., "# Cyclo Workflows([...])")
                 const afterHeader = trimmedLine.substring(trimmedLine.indexOf(sectionMatch[1]) + sectionMatch[1].length).trim();
                 if (!afterHeader) continue;
                 // Don't continue - fall through with afterHeader as the effective line
            }
            
            // If we fell through from a section header with inline content, use afterHeader
            const effectiveLine = (sectionMatch && trimmedLine.includes(sectionMatch[1])) 
                ? trimmedLine.substring(trimmedLine.indexOf(sectionMatch[1]) + sectionMatch[1].length).trim()
                : trimmedLine;
            
            // Skip comment lines within sections (except semantic Cyclo workflow titles)
            if (trimmedLine.startsWith('#')) {
                if (parsingSection === 'CYCLOS') {
                    const rawComment = trimmedLine.replace(/^#+\s*/, '').replace(/^Workflow\s*:\s*/i, '').trim();
                    if (rawComment && !/^empty/i.test(rawComment) && !/^cyclo workflows/i.test(rawComment)) {
                        pendingCycloName = rawComment.slice(0, 140);
                    }
                } else {
                    console.log(`[Parser] Skipping comment line within section ${parsingSection}: ${trimmedLine}`);
                }
                continue;
            }

            // Handle end of elementum block (comma separator)
            // Only applies when parsing the ELEMENTUM section
            if (trimmedLine === ',' && parsingSection === 'ELEMENTUM') {
                console.log(`[Parser] Completed Elementum block: ${currentElementumData?.name}`);
                currentElementumData = null; // Reset for the next elementum block
                continue;
            }

            // Main state machine logic based on current section
            switch (parsingSection) {
                case 'ELEMENTUM':
                    // Expected structure for an elementum block:
                    // Line 1: Elementum Definition (parsed by elemDefRegex)
                    // Line 2: Dependency Definition (parsed by depsRegex)
                    // Line 3 (Optional): Property Definitions (parsed by propsRegex & propEntryRegex)
                    // Line 4: Comma separator (handled above)
                    if (!currentElementumData) { // State: Expecting Elementum Definition Line
                        // Remove comments before matching elementum definition
                        const lineWithoutCommentElemDef = trimmedLine.split('#')[0].trim();
                        const elemMatch = lineWithoutCommentElemDef.match(elemDefRegex); // Use lineWithoutComment
                        if (elemMatch) {
                             const [, def, sourceCode] = elemMatch;
                             let elemCode, type;
                             // Determine type and code based on notation (;code, code;, code/)
                             if (def.startsWith(';')) { type = 'META'; elemCode = def[1]; }
                             else if (def.endsWith(';')) { type = 'STRUCTURAL'; elemCode = def[0]; }
                             else { type = 'COMPOSITE'; elemCode = def[0]; } 

                             // Look up full name and source UUID from pre-parsed dictionaries
                             const elemName = this.mappings.elementumNames[elemCode];
                             if (!elemName) { console.warn(`[Parser] Skipping elementum: Name not found for code ${elemCode} on line: ${trimmedLine}`); continue; }
                             const sourceUUID = this.mappings.sourceIds[sourceCode];
                             if (!sourceUUID) { console.warn(`[Parser] Skipping elementum ${elemName}: Source UUID missing for code ${sourceCode} on line: ${trimmedLine}`); continue; }

                             // Generate UUID and store mappings
                             const elemUUID = uuidv4();
                             this.mappings.elementumIds[elemCode] = elemUUID;
                             console.log(`[Parser] Found Elementum: ${elemName} (Code: ${elemCode}, UUID: ${elemUUID})`);
                             console.debug(`   [Parser] Type: ${type}, Source Code: ${sourceCode}, Source UUID: ${sourceUUID}`); // DEBUG

                             // Store elementum data temporarily and add to final list
                             currentElementumData = { code: elemCode, name: elemName, type: type, sourceCode: sourceCode, sourceUUID: sourceUUID, uuid: elemUUID, description: `${elemName} Elementum`, isInstantiable: type === 'COMPOSITE', dependencies: [], properties: [] };
                             parsedEntities.elementums.push(currentElementumData);
                        } else { 
                            if (lineWithoutCommentElemDef) { // Only warn if there was non-comment content
                                console.warn(`[Parser] Skipping unexpected line (expected elementum def): ${trimmedLine}`);
                            }
                        }
                    } else { // State: Have elementum data, expecting Dependency or Property Line
                        // Remove comments before matching dependency or properties
                        const lineWithoutCommentDepProp = trimmedLine.split('#')[0].trim();
                        
                        // --- Check for Dependency line FIRST ---
                        const depMatch = lineWithoutCommentDepProp.match(depsRegex); // Use lineWithoutComment
                        if (depMatch) {
                            // Parse dependencies based on the revised captured groups
                            const [, directDeps, inverseDeps, bidirectionalDeps, propsNotation] = depMatch;
                            const currentCode = currentElementumData.code;
                            console.log(`[Parser] Found Dependencies line for ${currentElementumData.name}: Direct="${directDeps || ''}" Inverse="${inverseDeps || ''}" Bidir="${bidirectionalDeps || ''}" Props="${propsNotation || ''}"`);

                            let propIndex = 0;
                            const processDependencies = (codes, relationshipType) => {
                                // Iterate char by char for concatenated codes
                                for (const targetCode of (codes || '')) { 
                                    const propShorthand = propsNotation[propIndex++] || 'n';
                                    const propagation = this.mapPropagationShorthand(propShorthand);
                                    if (!propagation) console.warn(`[Parser] Unknown propagation shorthand '${propShorthand}' for dependency`);

                                    let depData = {};
                                    // Determine relationship based on which section the code came from
                                    if (relationshipType === 'DIRECT') { // targetCode depends on currentCode
                                        depData = { antecedentCode: currentCode, dependentCode: targetCode, type: 'DIRECT', propagation: propagation || 'NONE' };
                                        console.log(`    [Parser] Adding Parsed Dependency: ${targetCode} depends on ${currentCode} (Type: DIRECT, Prop: ${depData.propagation})`);
                                    } else if (relationshipType === 'INVERSE') { // currentCode depends on targetCode
                                        depData = { antecedentCode: targetCode, dependentCode: currentCode, type: 'DIRECT', propagation: propagation || 'NONE' };
                                         console.log(`    [Parser] Adding Parsed Dependency: ${currentCode} depends on ${targetCode} (Type: DIRECT, Prop: ${depData.propagation})`);
                                    } else if (relationshipType === 'BIDIRECTIONAL') {
                                        depData = { 
                                            antecedentCode: targetCode, // Order for DB might depend on schema constraint (e.g., always smaller ID first?)
                                            dependentCode: currentCode,  // For now, keeping target as antecedent
                                            type: 'BIDIRECTIONAL', 
                                            propagation: propagation || 'NONE' 
                                        };
                                         console.log(`    [Parser] Adding Parsed Dependency: ${currentCode} <-> ${targetCode} (Type: BIDIR, Prop: ${depData.propagation})`);
                                        // NOTE: Ensure your 'dependency' table schema correctly handles or enforces the 'BIDIRECTIONAL' type 
                                        // or if it expects two separate 'DIRECT' entries for a bidirectional relationship.
                                    }
                                    
                                    // Push the single, correctly defined dependency relationship
                                    if (depData.antecedentCode && depData.dependentCode) {
                                        parsedEntities.dependencies.push(depData);
                                        // Add to currentElementumData.dependencies ONLY if needed for other parsing steps later
                                        // Make sure the format added here is consistent with how it might be used.
                                        // Example: currentElementumData.dependencies.push({ 
                                        //    targetCode: targetCode, 
                                        //    relationship: relationshipType, // Store the type of relationship for context
                                        //    type: depData.type, 
                                        //    propagation: depData.propagation 
                                        // });
                                    }
                                }
                            };

                            // Process each group according to its defined relationship type
                            processDependencies(directDeps, 'DIRECT');
                            processDependencies(inverseDeps, 'INVERSE');
                            processDependencies(bidirectionalDeps, 'BIDIRECTIONAL');
                        
                        // --- If NOT a dependency, check if it's a property line --- 
                        } else { 
                            // Use the same lineWithoutCommentDepProp here
                            const propMatch = lineWithoutCommentDepProp.match(propsRegex); // Use lineWithoutComment
                            if (propMatch) {
                                // Use lineWithoutCommentDepProp for the iteration as well
                                console.log(`[Parser] Found Properties for ${currentElementumData.name}: ${lineWithoutCommentDepProp}`); 
                                let match;
                                // Updated regex to handle both standard properties and array properties
                                // This pattern needs to correctly match array notation like 'Щ[(s)]!'
                                const propEntryRegex = /(\S+?)(?:\(\[([^)]+)\]\)|\(([^)]+)\)|\[(.*?)\])(!?)(\s+|$)/g;
                                propEntryRegex.lastIndex = 0; // Reset global regex state
                                
                                // Special debug for IRSNotice properties
                                if (currentElementumData.code === 'B') {
                                    console.log(`[CRITICAL DEBUG] Processing IRSNotice properties: "${lineWithoutCommentDepProp}"`);
                                    if (lineWithoutCommentDepProp.includes('Щ')) {
                                        console.log(`[CRITICAL DEBUG] IRSNotice properties contains Щ code`);
                                    }
                                }
                                
                                 // Iterate through all property codes found on the line
                                 while ((match = propEntryRegex.exec(lineWithoutCommentDepProp)) !== null) { // Use lineWithoutComment
                                    const fullEntry = match[0].trim();
                                    if (!fullEntry) continue;
                                    const propCode = match[1];
                                    console.debug(`    [Parser] Processing property code: ${propCode} for elementum: ${currentElementumData.name}`);
                                    
                                    // Special debug for Щ property
                                    if (propCode === 'Щ') {
                                        console.log(`[CRITICAL DEBUG] Found Щ property in ${currentElementumData.name}: Full match=${JSON.stringify(match)}`);
                                        const lookedUpName = this.mappings.propertyCodes[propCode];
                                        console.log(`[CRITICAL DEBUG] Lookup for Щ ('${propCode}') in propertyCodes within parseCschemaBody yielded: ${lookedUpName}`);
                                        if (!lookedUpName) {
                                            console.log(`[CRITICAL DEBUG] All propertyCodes keys at this point: ${JSON.stringify(Object.keys(this.mappings.propertyCodes))}`);
                                            const dictЩKey = Object.keys(this.mappings.propertyCodes).find(k => this.mappings.propertyCodes[k] === 'required_document_instances');
                                            if (dictЩKey) {
                                                console.log(`[CRITICAL DEBUG] Dictionary Щ key for 'required_document_instances' is: '${dictЩKey}' (length: ${dictЩKey.length}, charCode: ${dictЩKey.charCodeAt(0)}) vs current '${propCode}' (length: ${propCode.length}, charCode: ${propCode.charCodeAt(0)})`);
                                            } else {
                                                console.log("[CRITICAL DEBUG] 'required_document_instances' not found as a value in propertyCodes either.");
                                            }
                                        }
                                    }
                                    
                                    // Check different type notations
                                    // match[2] = array type in brackets like "Щ[(s)]" -> captures "s"
                                    // match[3] = standard type like "Щ(s)" -> captures "s"
                                    // match[4] = simple array type like "Щ[s]" -> captures "s"
                                    const arrayTypeInBrackets = match[2];
                                    const standardType = match[3];
                                    const simpleArrayType = match[4];
                                    const isRequiredMarker = match[5];
                                    
                                    // Determine actual type notation
                                    let actualTypeNotation;
                                    if (arrayTypeInBrackets) {
                                        // It's an array type with brackets like "Щ[(s)]"
                                        actualTypeNotation = `[${arrayTypeInBrackets}]`;
                                    } else if (standardType) {
                                        // It's a standard type like "Щ(s)"
                                        actualTypeNotation = standardType;
                                    } else if (simpleArrayType) {
                                        // It's a simple array type like "Щ[s]"
                                        actualTypeNotation = `[${simpleArrayType}]`;
                                    } else {
                                        // Default to string
                                        actualTypeNotation = 's';
                                    }
                                    
                                    // Look up property name using the Code -> Name map
                                     const propName = this.mappings.propertyCodes[propCode]; 
                                     if (!propName) { 
                                         console.warn(`[Parser] Skipping property: Name not found for code ${propCode} in elementum ${currentElementumData.name} on line: ${trimmedLine}`); 
                                         continue; 
                                     } // Added line context
                                     
                                     // Generate UUID and store mappings
                                     const fullKey = `${currentElementumData.name}.${propName}`;
                                     const propUUID = uuidv4();
                                     this.mappings.propertyIds[fullKey] = propUUID; 

                                     // Create property data object and add to lists
                                     const propertyData = {
                                         elementumName: currentElementumData.name,
                                         elementumCode: currentElementumData.code,
                                         key: propName,
                                         typeNotation: actualTypeNotation, // Store parsed type (e.g., "s", "b", "[s]")
                                         uuid: propUUID,
                                         code: propCode,
                                         isRequired: isRequiredMarker === '!' // Set based on captured marker
                                     };
                                     console.log(`    [Parser] Adding property: ${propName} (Code: ${propCode}, TypeNotation: ${actualTypeNotation}, Required: ${propertyData.isRequired})`);
                                     console.debug(`       [Parser] Full Key: ${fullKey}, UUID: ${propUUID}`); // DEBUG
                                     parsedEntities.properties.push(propertyData);
                                     currentElementumData.properties.push({ code: propCode, name: propName, typeNotation: actualTypeNotation });
                                 }
                            } else { 
                                // --- If not dependency or property, it's unexpected (and not a comment) ---
                                if (lineWithoutCommentDepProp) { // Only warn if there was non-comment content
                                    console.warn(`[Parser] Skipping unexpected line (not dep or prop): ${trimmedLine}`);
                                }
                            }
                        }
                    }
                    break;
                case 'MAPPINGS':
                    // Remove comments before matching mappings
                    const lineWithoutCommentMap = trimmedLine.split('#')[0].trim();
                    
                    console.debug(`[Parser MAPPINGS] Testing line: "${lineWithoutCommentMap}"`); // DEBUG
                    
                    // Expected structure: Property Mapping line (using propMappingRegex)
                    // Format: `<src_elem.prop>(op[:{logic}])<tgt_elem.prop>`
                    const mapMatch = lineWithoutCommentMap.match(this.propMappingRegex); // Use lineWithoutComment
                    
                    console.debug(`[Parser MAPPINGS] Using regex: ${this.propMappingRegex}`); // DEBUG
                    console.debug(`[Parser MAPPINGS] Match result: ${mapMatch ? JSON.stringify(mapMatch) : 'null'}`); // DEBUG

                    if (mapMatch) {
                         // Parse mapping details, including optional logic string
                         // Groups: 1=srcElem, 2=srcProp, 3=op, 4=logic (optional), 5=tgtElem, 6=tgtProp
                         const [, srcElemCode, srcPropCode, opNotation, logicString, tgtElemCode, tgtPropCode] = mapMatch;
                         let parsedLogic = logicString ? logicString.trim() : null; // Get logic string or null

                         // Compile-time normalization: expand 1-char Elementum codes inside VALIDATE_COMPOSITE_LINK.match
                         if (parsedLogic) {
                             try {
                                 const logicObj = JSON.parse(parsedLogic);
                                 if (
                                     logicObj &&
                                     String(logicObj.type || '').toUpperCase() === 'VALIDATE_COMPOSITE_LINK' &&
                                     logicObj.match &&
                                     typeof logicObj.match === 'object' &&
                                     !Array.isArray(logicObj.match)
                                 ) {
                                     const normalizedMatch = {};
                                     for (const [k, v] of Object.entries(logicObj.match)) {
                                         const resolvedName = (this.mappings.elementumNames && this.mappings.elementumNames[k]) || k;
                                         normalizedMatch[resolvedName] = v;
                                     }
                                     logicObj.match = normalizedMatch;
                                     parsedLogic = JSON.stringify(logicObj);
                                 }
                             } catch (_jsonErr) {
                                 // Handled downstream during insertion if invalid JSON
                             }
                         }

                         console.log(`[Parser] Found Mapping: ${srcElemCode}.${srcPropCode} -> ${tgtElemCode}.${tgtPropCode} (${opNotation}${parsedLogic ? ':' + parsedLogic : ''})`);
                         console.debug(`   [Parser] Parsed Mapping details: srcElem=${srcElemCode}, srcProp=${srcPropCode}, op=${opNotation}, logic=${parsedLogic}, tgtElem=${tgtElemCode}, tgtProp=${tgtPropCode}`); // DEBUG
                         
                         // Verify the codes exist in our dictionaries
                         const srcElemExists = this.mappings.elementumNames && this.mappings.elementumNames[srcElemCode];
                         const tgtElemExists = this.mappings.elementumNames && this.mappings.elementumNames[tgtElemCode];
                         const srcPropExists = this.mappings.propertyCodes && this.mappings.propertyCodes[srcPropCode];
                         const tgtPropExists = this.mappings.propertyCodes && this.mappings.propertyCodes[tgtPropCode];
                         
                         console.log(`   [Parser MAPPINGS] Verification: srcElem=${srcElemExists ? 'Found' : 'MISSING'}, tgtElem=${tgtElemExists ? 'Found' : 'MISSING'}, srcProp=${srcPropExists ? 'Found' : 'MISSING'}, tgtProp=${tgtPropExists ? 'Found' : 'MISSING'}`);
                         
                         if (!srcElemExists) console.warn(`   [Parser MAPPINGS] WARNING: Source elementum code "${srcElemCode}" not found in dictionary!`);
                         if (!tgtElemExists) console.warn(`   [Parser MAPPINGS] WARNING: Target elementum code "${tgtElemCode}" not found in dictionary!`);
                         if (!srcPropExists) console.warn(`   [Parser MAPPINGS] WARNING: Source property code "${srcPropCode}" not found in dictionary!`);
                         if (!tgtPropExists) console.warn(`   [Parser MAPPINGS] WARNING: Target property code "${tgtPropCode}" not found in dictionary!`);
                         
                         // Add the mapping even if there are warnings (may be resolved during insertion)
                         parsedEntities.praxisMappings.push({ 
                            srcElemCode, 
                            srcPropCode, 
                            opNotation, 
                            logicString: parsedLogic, 
                            tgtElemCode, 
                            tgtPropCode 
                         }); // Store logicString
                    } else if (lineWithoutCommentMap && lineWithoutCommentMap !== ',') { // Only warn if non-comment, non-comma content remains
                         console.warn(`[Parser] Skipping non-matching line in MAPPINGS: ${trimmedLine}`);
                         console.warn(`[Parser MAPPINGS] Line "${lineWithoutCommentMap}" failed to match pattern.`);
                         
                         // Try to give a hint about what might be wrong
                         if (lineWithoutCommentMap.includes('<') && lineWithoutCommentMap.includes('>')) {
                            const parts = lineWithoutCommentMap.match(/<([^>]+)>\s*\(([^)]+)\)\s*<([^>]+)>/);
                            if (parts) {
                                console.warn(`[Parser MAPPINGS] Contains potential mapping elements but failed regex. Found: <${parts[1]}>(${parts[2]})<${parts[3]}>`);
                            }
                         }
                    }
                    break;
                case 'VALIDATIONS':
                    // Remove comments before matching validations
                     const lineWithoutCommentVal = trimmedLine.split('#')[0].trim();
                     
                    // Expected structure: Validation line (using validationRegex)
                    // Format: `(<type_char>:<elem_code>,<prop_code>,<operator>,<right_operand>,"<error_message>")`
                    const validationMatch = lineWithoutCommentVal.match(validationRegex); // Use lineWithoutComment
                     if (validationMatch) {
                         // Parse validation details; add to parsedEntities.validations
                         // Groups: 1=type_char(opt), 2=elem_code, 3=prop_code, 4=op_notation, 5=right_operand, 6=error_message
                         const [, typeChar, elemCode, propCode, opNotationRaw, rightOperandRaw, errorMessage] = validationMatch;
                         const opNotation = opNotationRaw;
                         // Strip surrounding double-quotes from quoted literals (enums / regex patterns).
                         let rightOperand = (rightOperandRaw || '').trim();
                         if (rightOperand.length >= 2 && rightOperand.startsWith('"') && rightOperand.endsWith('"')) {
                             rightOperand = rightOperand.slice(1, -1);
                         }
                         const predicateType = (typeChar || 'V').toUpperCase(); // Default to 'V' if typeChar is missing

                         // Map type code to DB enum
                         let predicateTypeEnum;
                         switch(predicateType) {
                            case 'C': predicateTypeEnum = 'CONDITION'; break;
                            case 'T': predicateTypeEnum = 'TRIGGER'; break;
                            case 'V':
                            default: predicateTypeEnum = 'VALIDATION';
                         }
                         
                         // Handle 'M'/'REGEX' (MATCHES) separately by adding regex to property (VALIDATION only; C/T are non-blocking predicates)
                         if (predicateTypeEnum === 'VALIDATION' && (opNotation === 'M' || opNotation === 'REGEX')) {
                             const regexPattern = rightOperand.trim(); // Right operand is the pattern
                             const targetProperty = parsedEntities.properties.find(p => 
                                 p.elementumCode === elemCode && p.code === propCode
                             );
                             if (!targetProperty) {
                                 console.warn(`[Parser] Could not find property ${elemCode}.${propCode} to attach regex validation: ${trimmedLine}`);
                             } else if (
                                 String(targetProperty.key || '').toLowerCase() === 'id' ||
                                 String(targetProperty.key || '').toLowerCase().endsWith('_id')
                             ) {
                                 console.warn(`[Parser] Rejecting regex validation on identifier property ${targetProperty.elementumName}.${targetProperty.key}: ${trimmedLine}`);
                             } else {
                                 let validRegex = false;
                                 try {
                                     // Compile-time regex syntax guard
                                     new RegExp(regexPattern);
                                     validRegex = true;
                                 } catch (reErr) {
                                     console.warn(`[Parser] Rejecting malformed regex pattern "${regexPattern}" on ${targetProperty.elementumName}.${targetProperty.key}: ${reErr.message}`);
                                 }
                                 if (validRegex) {
                                     targetProperty.regexPattern = regexPattern; // Add the pattern
                                     targetProperty.patternErrorMessage = errorMessage; // Add the corresponding error message
                                     console.log(`[Parser] Added Regex Validation to Property ${elemCode}.${propCode}: ${regexPattern} (ErrMsg: ${errorMessage})`);
                                 }
                             }
                         } else {
                             // Handle other operators by adding to the validations list for predicate/validation tables
                             const mappedOperator = this.mapOperatorNotation(opNotation); // Map here for logging
                             if (mappedOperator) { // Only add if operator is valid for predicate table
                                 // Compile-time type safety: reject boolean literals ('true'/'false') on non-boolean properties in VALIDATION
                                 const targetPropForType = parsedEntities.properties.find(p =>
                                     p.elementumCode === elemCode && p.code === propCode
                                 );
                                 const normRhs = rightOperand.trim().toLowerCase();
                                 if (
                                     predicateTypeEnum === 'VALIDATION' &&
                                     (mappedOperator === 'EQUALS' || mappedOperator === 'NOT_EQUALS') &&
                                     (normRhs === 'true' || normRhs === 'false') &&
                                     targetPropForType &&
                                     targetPropForType.typeNotation !== 'b'
                                 ) {
                                     console.warn(
                                         `[Parser] Rejecting type-invalid boolean literal "${rightOperand.trim()}" on non-boolean property ${targetPropForType.elementumName}.${targetPropForType.key} (${targetPropForType.typeNotation}): ${trimmedLine}`
                                     );
                                     break;
                                 }
                                 console.log(`[Parser] Found Predicate (${predicateTypeEnum}): ${elemCode}.${propCode} ${mappedOperator} ${rightOperand}`); // Use mapped operator and type in log
                                 console.debug(`   [Parser] Parsed Predicate details: Type=${predicateTypeEnum}, ElemCode=${elemCode}, PropCode=${propCode}, Operator=${mappedOperator}, RightOperand=${rightOperand.trim()}, ErrorMsg="${errorMessage}"`); // DEBUG
                                 // --- Start: Check for and attach Enum string to property --- 
                                 if (predicateTypeEnum === 'VALIDATION' && mappedOperator === 'EQUALS' && rightOperand.includes('|')) {
                                     const enumString = rightOperand.trim();
                                     const targetProperty = parsedEntities.properties.find(p => 
                                        p.elementumCode === elemCode && p.code === propCode
                                     );
                                     if (targetProperty) {
                                         targetProperty.rawEnumString = enumString; // Attach raw string
                                         targetProperty.enumErrorMessage = errorMessage; // Add the corresponding error message
                                         console.log(`[Parser] Attached Enum String to Property ${elemCode}.${propCode}: ${enumString} (ErrMsg: ${errorMessage})`);
                                     } else {
                                         console.warn(`[Parser] Could not find property ${elemCode}.${propCode} to attach enum string: ${trimmedLine}`);
                                     }
                                 }
                                 // --- End: Check for and attach Enum string --- 
                                 // Store the DB enum type ('VALIDATION', 'CONDITION', 'TRIGGER')
                                 // This happens regardless of whether it was an enum, so predicate/validation tables are always populated.
                                 parsedEntities.validations.push({ 
                                    type: predicateTypeEnum, // Store the mapped DB enum value
                                    elementumCode: elemCode, 
                                    propertyCode: propCode, 
                                    operator: mappedOperator, 
                                    rightOperand: rightOperand.trim(), 
                                    errorMessage: errorMessage, 
                                    priority: 1 
                                }); 
                             } else {
                                 // mapOperatorNotation already warns about unknown operators
                             }
                         }
                     } else if (lineWithoutCommentVal && lineWithoutCommentVal !== ',') { // Only warn if non-comment, non-comma content remains
                         console.warn(`[Parser] Skipping non-matching line in VALIDATIONS: ${trimmedLine}`);
                     }
                    break;
                case 'GRANTS':
                    // Access grants are on one line, comments might be an issue? Apply pre-processing.
                    const lineWithoutCommentGrant = trimmedLine.split('#')[0].trim();
                    let grantMatch;
                    accessGrantRegex.lastIndex = 0; 
                    let foundGrantOnLine = false;
                    while ((grantMatch = accessGrantRegex.exec(lineWithoutCommentGrant)) !== null) { // Use lineWithoutComment
                         foundGrantOnLine = true;
                         const [, roleCode, permissionsStr, elemCode] = grantMatch;
                         console.log(`[Parser] Found Grant Segment: Role ${roleCode} [${permissionsStr}] -> ${elemCode}`);
                         // Iterate through each permission character (R, W, A, D; also C/U -> WRITE)
                         const seenPermsForGrant = new Set();
                         for (const permChar of permissionsStr) {
                              const permission = this.mapPermissionShorthand(permChar);
                              if (permission && !seenPermsForGrant.has(permission)) {
                                 seenPermsForGrant.add(permission);
                                 parsedEntities.accessGrants.push({ 
                                    roleCode: roleCode, 
                                    permission: permission,
                                    elementumCode: elemCode 
                                 });
                                 console.log(`    [Parser] Added Grant: Role ${roleCode}, Perm ${permission}, Elem ${elemCode}`);
                              } else if (!permission) {
                                 console.warn(`[Parser] Skipping unknown permission character '${permChar}' in grant: ${trimmedLine}`);
                              }
                         }
                    }
                    if (!foundGrantOnLine && lineWithoutCommentGrant && lineWithoutCommentGrant !== ',') { 
                        console.warn(`[Parser] Skipping non-matching line in GRANTS: ${trimmedLine}`);
                    }
                    break;
                case 'WEBHOOKS':
                    // Webhooks are simple lines, comments could interfere. Apply pre-processing.
                    const lineWithoutCommentHook = trimmedLine.split('#')[0].trim();
                    const webhookMatch = lineWithoutCommentHook.match(webhookRegex); // Use lineWithoutComment
                    if (webhookMatch) {
                        // Parse webhook details; add to parsedEntities.webhooks
                        const [, elemCode, url, events] = webhookMatch;
                        const eventList = events.split(',').map(e => e.trim());
                        console.log(`[Parser] Found Webhook: ${elemCode} -> ${url} [${eventList.join(', ')}]`); // Log cleaned events
                        console.debug(`   [Parser] Parsed Webhook details: ElemCode=${elemCode}, URL=${url}, Events=${JSON.stringify(eventList)}`); // DEBUG
                        parsedEntities.webhooks.push({ elementumCode: elemCode, url: url, eventTypes: eventList });
                    } else if (lineWithoutCommentHook && lineWithoutCommentHook !== ',') { 
                         console.warn(`[Parser] Skipping non-matching line in WEBHOOKS: ${trimmedLine}`);
                    }
                    break;
                case 'CYCLOS':
                    // Capture semantic workflow name from preceding "# Workflow: <Name>" or "# <Name>" comment
                    if (effectiveLine.startsWith('#')) {
                        const rawComment = effectiveLine.replace(/^#+\s*/, '').replace(/^Workflow\s*:\s*/i, '').trim();
                        if (rawComment && !/^empty/i.test(rawComment) && !/^cyclo workflows/i.test(rawComment)) {
                            pendingCycloName = rawComment.slice(0, 140);
                        }
                        break;
                    }
                    // Use effectiveLine (handles inline content after section header)
                    // Don't split on # because the JSON inside steps contains no # anyway
                     const lineWithoutCommentCyclo = effectiveLine;
                     const cycloMatch = lineWithoutCommentCyclo.match(cycloWorkflowRegex);
                     if (cycloMatch) {
                         // Add raw steps string + optional semantic name to parsedEntities.cycloWorkflows
                         const stepsString = cycloMatch[1];
                         console.log(`[Parser] Found Cyclo definition${pendingCycloName ? ` (${pendingCycloName})` : ''}`);
                         console.debug(`   [Parser] Raw Cyclo Steps: ${stepsString}`); // DEBUG
                         parsedEntities.cycloWorkflows.push({ name: pendingCycloName, rawSteps: stepsString });
                         pendingCycloName = null;
                     } else if (lineWithoutCommentCyclo && lineWithoutCommentCyclo !== ',') { 
                         console.warn(`[Parser] Skipping non-matching line in CYCLOS: ${trimmedLine}`);
                     }
                     break;
                default: // Should not be reached if section parsing is correct
                    if (trimmedLine) { 
                        console.warn(`[Parser] Skipping line in UNKNOWN/NONE section: ${trimmedLine}`);
                    }
                    break;
            } // End Switch
        } // End For loop

        console.log('[Populator] CSCHEMA body parsing complete.');
        return parsedEntities;
    }
    
    // --- Helper & Mapping Methods ---
    /** Maps compact operator notation to database enum values */
    mapOperatorNotation(notation) {
        // NOTE: CSchema uses multi-character operators (<=, >=, !=) and word operators (IN, REGEX).
        // Previously only single-char keys existed, so <=, >=, != all silently fell through to the
        // `|| 'EQUALS'` default — collapsing range checks into equality and INVERTING `!=`.
        const map = {
            '=':'EQUALS', '==':'EQUALS',
            '!=':'NOT_EQUALS', '!':'NOT_EQUALS',
            '>':'GREATER_THAN', '<':'LESS_THAN',
            '>=':'GREATER_THAN_OR_EQUAL', '<=':'LESS_THAN_OR_EQUAL',
            'IN':'EQUALS', // validator treats EQUALS + pipe-delimited right operand as enum membership
            'REGEX':'MATCHES_PATTERN', 'M':'MATCHES_PATTERN',
            'C':'CONTAINS', '!C':'NOT_CONTAINS',
        };
        const mapped = map[notation];
        if (!mapped) {
            console.warn(`[Mapper] Unknown operator notation '${notation}', defaulting to EQUALS.`);
            return 'EQUALS';
        }
        return mapped;
    }
    /** Maps compact propagation notation to database enum values */
    mapPropagationShorthand(shorthand) {
         const map = { 'c':'CASCADE', 'r':'RESTRICT', 's':'SET_NULL', 'n':'SET_NULL' };
         const propagation = map[shorthand];
         if (!propagation) {
             console.warn(`[Mapper] Unknown propagation shorthand '${shorthand}', defaulting to SET_NULL.`);
             return 'SET_NULL';
         }
         if (shorthand === 'n') {
             console.warn(`[Mapper] Coerced 'n' (NONE) propagation shorthand to SET_NULL to satisfy enforce_propagation constraint.`);
         }
         return propagation;
    }
    /** Maps compact permission notation to database enum values */
    mapPermissionShorthand(shorthand) {
        const map = { 'R':'READ', 'W':'WRITE', 'C':'WRITE', 'U':'WRITE', 'A':'ADMIN', 'D':'DELETE' };
        return map[shorthand.toUpperCase()]; // Use uppercase for safety
    }
    /** Inverts dependency type (DIRECT <-> INVERSE) */
    invertDepType(type) {
        if (type === 'DIRECT') return 'INVERSE';
        if (type === 'INVERSE') return 'DIRECT';
        return 'BIDIRECTIONAL';
    }

    /** Maps compact praxis notation to database enum values */
    mapPraxisNature(notation) {
        const map = { 't':'TRANSFORM', 'v':'VALIDATE', 'n':'NOTIFY', 'i':'INTEGRATE' }; // Assuming 'i' for INTEGRATE if needed
        const nature = map[notation.toLowerCase()];
        if (!nature) {
            console.warn(`[Mapper] Unknown praxis notation '${notation}', defaulting to TRANSFORM.`);
            return 'TRANSFORM';
        }
        return nature;
    }

    // --- Insertion Methods ---
    // Each method takes the DB client and the corresponding array from parsedEntities.
    // They look up UUIDs from the this.mappings object populated during parsing.
    async insertSources(client) {
        console.log('   [Inserter] Populating sourceIds map:');
        for (const name in this.mappings.sourceCodes) {
            const code = this.mappings.sourceCodes[name];
            const id = uuidv4(); // Generate potential new ID
            const type = code.startsWith('E') ? 'EXTERNAL' : code.startsWith('M') ? 'IMPORTED' : 'INTERNAL';
            const verification = 'None';
            console.log(`   Upserting Source: ${name} (Code: ${code})`);
            console.debug(`      [Inserter] Attempting Upsert: Name=${name}, Type=${type}, Verification=${verification}, PotentialNewID=${id}`);
            
            // Use ON CONFLICT DO UPDATE to ensure the row exists and get the actual ID
            const result = await client.query(
                `INSERT INTO source (id, name, type, verification_method) 
                 VALUES ($1, $2, $3, $4) 
                 ON CONFLICT (name) 
                 DO UPDATE SET type = EXCLUDED.type, verification_method = EXCLUDED.verification_method
                 RETURNING id`, 
                [id, name, type, verification]
            );
            
            const actualId = result.rows[0].id;
            this.mappings.sourceIds[code] = actualId; // Store the actual ID from the DB
            console.log(`      -> Mapped source code '${code}' to ACTUAL DB UUID '${actualId}'`);

        }
        console.log('   [Inserter] Final sourceIds map:', JSON.stringify(this.mappings.sourceIds));
    }

     async insertRoles(client) {
        // Apply similar UPSERT RETURNING id logic for roles
        console.log('   [Inserter] Populating roleIds map:');
        for (const name in this.mappings.roleCodes) {
            const code = this.mappings.roleCodes[name];
            const id = uuidv4(); // Generate potential new ID
            const description = `${name} Role`;
            console.log(`   Upserting Role: ${name} (Code: ${code})`);
            console.debug(`      [Inserter] Attempting Upsert: Name=${name}, Description=${description}, PotentialNewID=${id}`);
            
            const result = await client.query(
                `INSERT INTO role (id, name, description) 
                 VALUES ($1, $2, $3) 
                 ON CONFLICT (name) 
                 DO UPDATE SET description = EXCLUDED.description 
                 RETURNING id`, 
                [id, name, description]
            );
            
            const actualId = result.rows[0].id;
            this.mappings.roleIds[code] = actualId; // Store the actual ID from the DB
            console.log(`      -> Mapped role code '${code}' to ACTUAL DB UUID '${actualId}'`);
        }
         console.log('   [Inserter] Final roleIds map:', JSON.stringify(this.mappings.roleIds));
    }

    async insertElementums(client, elementums) {
        console.log('   [Inserter] Current sourceIds map before inserting elementums:', JSON.stringify(this.mappings.sourceIds));
        let elementumsInsertedCount = 0; // Counter for successful inserts
        for (const elem of elementums) {
            const id = uuidv4(); // Generate UUID before mapping lookup
            // Store the generated ID immediately in the mapping
            // This ensures even if the INSERT is skipped, subsequent lookups might find an ID
            // (though the entity won't exist in DB if all are skipped)
            this.mappings.elementumIds[elem.code] = id; 
            
            console.log(`      Looking up source UUID for code '${elem.sourceCode}'`);
            const sourceUUID = this.mappings.sourceIds[elem.sourceCode];
            if (!sourceUUID) {
                console.error(`      Lookup FAILED for source code '${elem.sourceCode}'. Current sourceIds map:`, JSON.stringify(this.mappings.sourceIds));
                // Throwing an error here is correct as it's a fatal mapping issue
                throw new Error(`Source UUID not found for code ${elem.sourceCode} needed by Elementum ${elem.name}`);
            }
            console.log(`   Inserting Elementum: ${elem.name} (Code: ${elem.code}, Attempting ID: ${id})`);
            console.debug(`      [Inserter] Values: ID=${id}, Type=${elem.type}, Code=${elem.code}, Name=${elem.name}, Desc=${elem.description || `${elem.name} Elementum`}, SourceID=${sourceUUID}, Instantiable=${elem.isInstantiable ?? true}`); // DEBUG
            
            // Execute the query and check rowCount
            const result = await client.query(
                'INSERT INTO elementum (id, type, code, name, description, source_id, is_instantiable) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (code, source_id) DO NOTHING',
                [id, elem.type, elem.code, elem.name, elem.description || `${elem.name} Elementum`, sourceUUID, elem.isInstantiable ?? true]
            );

            if (result.rowCount > 0) {
                elementumsInsertedCount++;
                console.log(`      -> Successfully INSERTED Elementum: ${elem.name} with ID: ${id}`);
            } else {
                 // Log if ON CONFLICT DO NOTHING was triggered
                 console.warn(`      -> INSERT skipped for Elementum ${elem.name} (Code: ${elem.code}, Attempted ID: ${id}) due to ON CONFLICT DO NOTHING.`);
                 // We don't necessarily throw an error here, but we track the count.
            }
        }
        
        // If no elementums were inserted, they already exist - look up their actual IDs
        if (elementums.length > 0 && elementumsInsertedCount === 0) {
            console.log('[Inserter] All elementums already exist (incremental deploy). Looking up existing IDs...');
            for (const elem of elementums) {
                const sourceUUID = this.mappings.sourceIds[elem.sourceCode];
                if (!sourceUUID) continue;
                const lookup = await client.query(
                    'SELECT id FROM elementum WHERE code = $1 AND source_id = $2',
                    [elem.code, sourceUUID]
                );
                if (lookup.rows.length > 0) {
                    this.mappings.elementumIds[elem.code] = lookup.rows[0].id;
                    console.log(`      -> Mapped existing Elementum ${elem.name} (${elem.code}) to DB ID: ${lookup.rows[0].id}`);
                }
            }
        } else if (elementums.length > 0 && elementumsInsertedCount < elementums.length) {
            // Some inserted, some skipped - look up the skipped ones
            console.log(`[Inserter] ${elementumsInsertedCount}/${elementums.length} inserted, looking up existing IDs for skipped ones...`);
            for (const elem of elementums) {
                const sourceUUID = this.mappings.sourceIds[elem.sourceCode];
                if (!sourceUUID) continue;
                const lookup = await client.query(
                    'SELECT id FROM elementum WHERE code = $1 AND source_id = $2',
                    [elem.code, sourceUUID]
                );
                if (lookup.rows.length > 0) {
                    this.mappings.elementumIds[elem.code] = lookup.rows[0].id;
                }
            }
        }
        console.log(`   [Inserter] Finished inserting elementums. Total attempted: ${elementums.length}, Successfully inserted: ${elementumsInsertedCount}`);
    }

    async insertProperties(client, properties) {
         for (const prop of properties) {
            const id = this.mappings.propertyIds[`${prop.elementumName}.${prop.key}`];
            if (!id) {
                console.warn(`[Inserter] Property UUID not found for ${prop.elementumName}.${prop.key}. Skipping.`);
                continue; 
            }
            const elementumCode = this.mappings.elementumCodes[prop.elementumName];
            const elementumUUID = this.mappings.elementumIds[elementumCode];
            if (!elementumUUID) throw new Error(`Elementum UUID not found for name ${prop.elementumName}`);

            let valueType = 'STRING'; // Default main type
            let subType = null;     // Default sub type
            // Ensure notation is treated consistently (lowercase)
            const notation = prop.typeNotation ? prop.typeNotation.toLowerCase() : 's'; 

            // Check if it's an array notation like [s] or [(s)]
            if (notation.startsWith('[') && notation.endsWith(']')) {
                console.log(`[Inserter] Detected array property: ${prop.elementumName}.${prop.key} with notation ${notation}`);
                valueType = 'ARRAY';
                
                // Extract the subtype from inside the brackets (e.g., [s] -> s)
                const innerMatch = notation.match(/\[(.*?)\]/);
                if (innerMatch && innerMatch[1]) {
                    const innerType = innerMatch[1].trim();
                    // Map to database type
                    subType = this.typeNotationMap[innerType] || 'STRING';
                    console.log(`[Inserter] Array property ${prop.elementumName}.${prop.key} has subtype ${subType}`);
                } else {
                    subType = 'STRING'; // Default subtype
                    console.log(`[Inserter] Array property ${prop.elementumName}.${prop.key} using default STRING subtype`);
                }
            } else {
                // Handle simple types (s, i, f, b, d)
                valueType = this.typeNotationMap[notation] || 'STRING';
                console.log(`[Inserter] Regular property ${prop.elementumName}.${prop.key} has type ${valueType}`);
                // Simple types do not have a sub_type
                subType = null;
            }
            
            const isRequired = prop.isRequired; // Use the parsed value
            let validationRules = {}; // Initialize an empty object

            // Check for attached raw Enum string
            if (prop.rawEnumString) {
                validationRules.enum = prop.rawEnumString.split('|').map(s => s.trim());
            }

            // Handle regex passed from validation section (M operator)
            if (prop.regexPattern) {
                validationRules.pattern = prop.regexPattern;
            }

            // Add associated error message
            if (prop.enumErrorMessage) {
                validationRules.errorMessage = prop.enumErrorMessage;
            } else if (prop.patternErrorMessage) {
                validationRules.errorMessage = prop.patternErrorMessage;
            }

            // Convert validationRules object to JSON string if not empty
            let validationRulesJson = Object.keys(validationRules).length > 0 
                ? JSON.stringify(validationRules) 
                : null;

            // Prepare parameters for the query
            const queryParams = [
                id, 
                elementumUUID, 
                prop.key, 
                valueType, 
                subType, 
                isRequired,
                validationRulesJson // Add the JSON string or null
            ];

            // Prepare the SQL query string - RETURNING id to get actual DB id (may differ on conflict)
            const columns = 'id, elementum_id, key, value_type, sub_type, required, validation_rules';
            const values = '$1, $2, $3, $4, $5, $6, $7';
            const sql = `INSERT INTO property (${columns}) VALUES (${values}) ON CONFLICT (elementum_id, key) DO UPDATE SET validation_rules = EXCLUDED.validation_rules RETURNING id`;

            console.log(`   Inserting Property: ${prop.elementumName}.${prop.key} (ID: ${id}, DB Type: ${valueType}, SubType: ${subType}, Required: ${isRequired}, Validation: ${validationRulesJson})`);
            console.debug(`      [Inserter] Values: ${JSON.stringify(queryParams)}`); // DEBUG
            const propResult = await client.query(sql, queryParams);
            // Use the actual DB id (existing or newly inserted) for mapping
            const actualPropId = propResult.rows[0]?.id || id;
            this.mappings.propertyIds[`${prop.elementumName}.${prop.key}`] = actualPropId;
         }
    }

     async insertDependencies(client, dependencies) {
         for (const dep of dependencies) {
            const antecedentUUID = this.mappings.elementumIds[dep.antecedentCode];
            const dependentUUID = this.mappings.elementumIds[dep.dependentCode];
            if (!antecedentUUID) { console.warn(`Skipping dependency: Antecedent UUID not found for code ${dep.antecedentCode}`); continue; }
            if (!dependentUUID) { console.warn(`Skipping dependency: Dependent UUID not found for code ${dep.dependentCode}`); continue; }

            // Get elementum names for better error messages
            const antecedentName = this.mappings.elementumNames[dep.antecedentCode] || dep.antecedentCode;
            const dependentName = this.mappings.elementumNames[dep.dependentCode] || dep.dependentCode;

            // Check for NONE propagation and warn clearly
            if (dep.propagation === 'NONE') {
                console.error(`ERROR: Invalid dependency found: ${dependentName}(${dep.dependentCode}) -> ${antecedentName}(${dep.antecedentCode}) has NONE propagation.`);
                console.error(`       This violates the enforce_propagation constraint. Please update the schema to use a valid propagation (CASCADE, RESTRICT, SET_NULL).`);
                console.error(`       Look for "{...}{...}" notation in the ${antecedentName} elementum definition and change any 'n' to 's' for SET_NULL.`);
                // Still attempt to insert with a valid propagation to avoid breaking the entire process
                dep.propagation = 'SET_NULL';
                console.log(`       Attempting to continue with SET_NULL propagation instead.`);
            }

            console.log(`   Inserting Dependency: ${dependentName}(${dep.dependentCode}) -> ${antecedentName}(${dep.antecedentCode}) (${dep.type}, ${dep.propagation})`);
            const depId = uuidv4(); // Generate ID here for logging
            console.debug(`      [Inserter] Values: ID=${depId}, AntecedentID=${antecedentUUID}, DependentID=${dependentUUID}, Type=${dep.type}, Propagation=${dep.propagation}`); // DEBUG
            try {
                await client.query(
                    'INSERT INTO dependency (id, antecedent_id, dependent_id, type, propagation) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (antecedent_id, dependent_id) DO NOTHING',
                    [depId, antecedentUUID, dependentUUID, dep.type, dep.propagation]
                );
            } catch (error) {
                // If insert fails, provide a detailed error message
                if (error.code === '23514' && error.constraint === 'enforce_propagation') {
                    console.error(`ERROR: Database rejected dependency: ${dependentName}(${dep.dependentCode}) -> ${antecedentName}(${dep.antecedentCode}) with propagation ${dep.propagation}.`);
                    console.error(`       This violates the enforce_propagation constraint. Check the schema definition and update any 'n' to 's' for SET_NULL.`);
                    throw new Error(`Failed to insert dependency between ${dependentName} and ${antecedentName}: Invalid propagation ${dep.propagation}`);
                } else {
                    throw error; // Rethrow other errors
                }
            }
         }
     }

    async insertPredicatesAndValidations(client, validations) {
        const predicateCache = {}; // Cache predicate lookups/inserts: key uses resolved UUIDs/values

        for (const val of validations) {
            const elementumCode = val.elementumCode;
            const elementumUUID = this.mappings.elementumIds[elementumCode];
            if (!elementumUUID) { console.warn(`[Validation Inserter] Skipping validation: Elementum UUID not found for code ${elementumCode}`); continue; }
            const elementumName = this.mappings.elementumNames[elementumCode]; // Need name for property lookup
            if (!elementumName) { console.warn(`[Validation Inserter] Skipping validation: Elementum Name not found for code ${elementumCode}`); continue; }
            
            const leftPropertyCode = val.propertyCode; 
            const operator = val.operator; // DB enum value like 'EQUALS', 'GREATER_THAN'
            const rawRightOperand = val.rightOperand.trim(); // Trimmed raw value from schema
            const errorMessage = val.errorMessage;
            const priority = val.priority;
            const predicateType = val.type; // 'VALIDATION', 'CONDITION', 'TRIGGER'

            // --- Resolve Left Operand (Must be a Property UUID) ---
            let leftOperandUUID;
            try {
                const leftPropName = this.mappings.propertyCodes[leftPropertyCode];
                if (!leftPropName) throw new Error(`Property name not found for code ${leftPropertyCode}`);
                const leftFullKey = `${elementumName}.${leftPropName}`;
                leftOperandUUID = this.mappings.propertyIds[leftFullKey];
                if (!leftOperandUUID) throw new Error(`Property UUID not found for key ${leftFullKey}`);
                console.debug(`   [Validation Inserter] Resolved Left Operand: ${elementumCode}.${leftPropertyCode} -> UUID ${leftOperandUUID}`);
            } catch (err) {
                console.warn(`[Validation Inserter] Skipping validation: Failed to resolve left operand UUID for ${elementumCode}.${leftPropertyCode}. Error: ${err.message}`);
                continue;
            }

            // --- Resolve Right Operand (Could be Property UUID or Literal) ---
            let rightOperandValue; // This will hold the UUID or the literal
            let isRightOperandProperty = false; 
            const rightPropName = this.mappings.propertyCodes[rawRightOperand]; // Is the raw operand a known property code?
            let rightOperandPropertyUUID = null;

            if (rightPropName) { // If it's a known property code... 
                // ...check if it exists on the *same* elementum
                const rightFullKey = `${elementumName}.${rightPropName}`;
                rightOperandPropertyUUID = this.mappings.propertyIds[rightFullKey];
                if (rightOperandPropertyUUID) {
                    // It IS a property of the same elementum!
                    isRightOperandProperty = true;
                    rightOperandValue = rightOperandPropertyUUID;
                     console.debug(`   [Validation Inserter] Resolved Right Operand: ${elementumCode}.${rawRightOperand} -> UUID ${rightOperandValue}`);
                } else {
                    // It's a known property code, but not for this elementum - treat as literal
                     console.debug(`   [Validation Inserter] Right Operand '${rawRightOperand}' is a property code but not found on elementum ${elementumName}. Treating as literal.`);
                     rightOperandValue = rawRightOperand; 
                }
            } else {
                 // Not a known property code, treat as literal
                 console.debug(`   [Validation Inserter] Right Operand '${rawRightOperand}' is not a known property code. Treating as literal.`);
                 rightOperandValue = rawRightOperand;
            }

            // --- Find or Create Predicate --- 
            let predicateId;
            // Use resolved UUIDs/values for cache key
            const predicateCacheKey = `${leftOperandUUID}_${operator}_${rightOperandValue}_${predicateType}`;

            if (predicateCache[predicateCacheKey]) {
                predicateId = predicateCache[predicateCacheKey];
                 console.debug(`   [Validation Inserter] Using cached Predicate ID: ${predicateId} for key ${predicateCacheKey}`);
            } else {
                 // Query using resolved UUID/value for left and right operands
                 console.debug(`   [Validation Inserter] Querying predicate: LeftOp=${leftOperandUUID}, Op=${operator}, RightOp=${rightOperandValue} (Type: ${predicateType})`);
                 const existingPredicate = await client.query(
                    'SELECT id FROM predicate WHERE left_operand = $1 AND operator = $2 AND right_operand = $3 AND type = $4',
                    [leftOperandUUID, operator, rightOperandValue, predicateType]
                 );

                 if (existingPredicate.rows.length > 0) {
                    predicateId = existingPredicate.rows[0].id;
                    // Log with original codes for readability, but mention UUIDs used
                    console.log(`   Found existing Predicate: ${elementumCode}.${leftPropertyCode} ${operator} ${rawRightOperand} (LeftUUID: ${leftOperandUUID}, RightVal: ${rightOperandValue}) -> Predicate ID: ${predicateId}`);
                 } else {
                    // Insert new predicate using resolved UUID/value
                    predicateId = uuidv4();
                    // Log with original codes for readability
                    console.log(`   Inserting Predicate: ${elementumCode}.${leftPropertyCode} ${operator} ${rawRightOperand}`); 
                    console.debug(`      [Inserter] Predicate Values: ID=${predicateId}, Type=${predicateType}, LeftOp=${leftOperandUUID}, Operator=${operator}, RightOp=${rightOperandValue}`);
                    try {
                         await client.query(
                            'INSERT INTO predicate (id, type, left_operand, operator, right_operand) VALUES ($1, $2, $3, $4, $5)',
                            [predicateId, predicateType, leftOperandUUID, operator, rightOperandValue]
                         );
                    } catch (predInsertError) {
                         if (predInsertError.code === '23505') { 
                             console.warn(`   Predicate insert conflicted for ${elementumCode}.${leftPropertyCode} ${operator} ${rawRightOperand}, likely race condition. Re-fetching ID...`);
                             const refetchedPredicate = await client.query(
                                 'SELECT id FROM predicate WHERE left_operand = $1 AND operator = $2 AND right_operand = $3 AND type = $4',
                                 [leftOperandUUID, operator, rightOperandValue, predicateType]
                             );
                             if (refetchedPredicate.rows.length > 0) {
                                 predicateId = refetchedPredicate.rows[0].id;
                             } else {
                                 console.error(`   FATAL: Predicate insert failed and re-fetch also failed for ${elementumCode}.${leftPropertyCode} ${operator} ${rawRightOperand}. Error: ${predInsertError.message}`);
                                 throw predInsertError;
                             }
                         } else {
                            console.error(`   Failed to insert predicate ${elementumCode}.${leftPropertyCode} ${operator} ${rawRightOperand}. Error: ${predInsertError.message}`);
                            throw predInsertError;
                         }
                    }
                 }
                 predicateCache[predicateCacheKey] = predicateId; // Cache the found/created ID
            }
            // --- End Find or Create Predicate ---

            // --- Insert Validation with Predicate ID ---
            // (Validation table links Elementum UUID to Predicate ID - unchanged)
            const validationId = uuidv4();
            console.log(`   Inserting Validation link for Elementum ${elementumCode} to Predicate ${predicateId}`);
            console.debug(`      [Inserter] Validation Values: ID=${validationId}, ElementumID=${elementumUUID}, PredicateID=${predicateId}, ErrMsg=${errorMessage}, Priority=${priority}`);
            try {
                 const existingValidation = await client.query(
                    'SELECT id FROM validation WHERE elementum_id = $1 AND predicate_id = $2',
                    [elementumUUID, predicateId]
                 );
                 if (existingValidation.rows.length > 0) {
                    await client.query(
                       'UPDATE validation SET error_message = $1, priority = $2 WHERE id = $3',
                       [errorMessage, priority, existingValidation.rows[0].id]
                    );
                 } else {
                    await client.query(
                       'INSERT INTO validation (id, elementum_id, predicate_id, error_message, priority) VALUES ($1, $2, $3, $4, $5)',
                       [validationId, elementumUUID, predicateId, errorMessage, priority]
                    );
                 }
            } catch(validationInsertError) {
                 console.error(`   Failed to insert validation for Elementum ${val.elementumCode}. PredicateID: ${predicateId}. Error: ${validationInsertError.message}`);
                 throw validationInsertError;
            }
             // --- End Insert Validation ---
        }
    }

    async insertAccessGrants(client, accessGrants) {
        for (const grant of accessGrants) {
            const roleUUID = this.mappings.roleIds[grant.roleCode];
            if (!roleUUID) { console.warn(`Skipping access grant: Role UUID not found for code ${grant.roleCode}`); continue; }
            const elementUUID = this.mappings.elementumIds[grant.elementumCode];
            if (!elementUUID) { console.warn(`Skipping access grant: Element UUID not found for code ${grant.elementumCode}`); continue; }

            console.log(`[Parser] Found Grant: Role ${grant.roleCode} [${grant.permission}] -> ${grant.elementumCode}`);
            console.debug(`      [Inserter] Values: ID=${uuidv4()}, RoleID=${roleUUID}, ElementumID=${elementUUID}, Permission=${grant.permission}`); // DEBUG
            await client.query(
                'INSERT INTO access_grant (id, role_id, elementum_id, permission) VALUES ($1, $2, $3, $4) ON CONFLICT (role_id, elementum_id, permission) DO NOTHING',
                [uuidv4(), roleUUID, elementUUID, grant.permission]
            );
        }
    }

    async insertWebhooks(client, webhooks) {
        for (const webhook of webhooks) {
            const elementUUID = this.mappings.elementumIds[webhook.elementumCode];
            if (!elementUUID) { console.warn(`Skipping webhook: Element UUID not found for code ${webhook.elementumCode}`); continue; }

            console.log(`[Parser] Found Webhook: ${webhook.elementumCode} -> ${webhook.url} [${webhook.eventTypes.join(', ')}]`);
            // Format as PostgreSQL array literal: {C,U,D}
            const eventTypesArray = `{${webhook.eventTypes.join(',')}}`;
            console.debug(`      [Inserter] Values: ID=${uuidv4()}, ElementumID=${elementUUID}, URL=${webhook.url}, EventTypes=${eventTypesArray}`);
            const existingWebhook = await client.query(
                'SELECT id FROM webhook WHERE elementum_id = $1 AND url = $2',
                [elementUUID, webhook.url]
            );
            if (existingWebhook.rows.length > 0) {
                await client.query(
                    'UPDATE webhook SET event_types = $1 WHERE id = $2',
                    [eventTypesArray, existingWebhook.rows[0].id]
                );
            } else {
                await client.query(
                    'INSERT INTO webhook (id, elementum_id, url, event_types) VALUES ($1, $2, $3, $4)',
                    [uuidv4(), elementUUID, webhook.url, eventTypesArray]
                );
            }
        }
    }

    async insertPraxisMappings(client, praxisMappings) {
        console.log(`   [Inserter] Received ${praxisMappings.length} praxis mappings.`);
        if (!praxisMappings || praxisMappings.length === 0) {
            console.log("   [Inserter] No praxis mappings to insert.");
            return;
        }
        
        console.log("   [DEBUG] All praxis mappings to be processed:", JSON.stringify(praxisMappings));

        const praxisCache = {}; // Cache to avoid inserting duplicate praxis records: key = "srcElemId_tgtElemId_nature"
        let successCount = 0;
        let skippedCount = 0;

        for (const mapping of praxisMappings) {
            try {
                console.log(`   [Praxis DEBUG] Processing mapping: ${JSON.stringify(mapping)}`);
                
                // 1. Lookup Elementum UUIDs
                const srcElemUUID = this.mappings.elementumIds[mapping.srcElemCode];
                const tgtElemUUID = this.mappings.elementumIds[mapping.tgtElemCode];
                
                if (!srcElemUUID) { 
                    console.warn(`[Praxis Inserter] Skipping mapping: Source elementum UUID not found for code ${mapping.srcElemCode}`);
                    console.warn(`   [Praxis DEBUG] Available elementumIds: ${JSON.stringify(this.mappings.elementumIds)}`);
                    skippedCount++;
                    continue; 
                }
                if (!tgtElemUUID) { 
                    console.warn(`[Praxis Inserter] Skipping mapping: Target elementum UUID not found for code ${mapping.tgtElemCode}`);
                    console.warn(`   [Praxis DEBUG] Available elementumIds: ${JSON.stringify(this.mappings.elementumIds)}`);
                    skippedCount++;
                    continue; 
                }

                // 2. Lookup Property UUIDs
                // Find property names first
                const srcPropName = this.mappings.propertyCodes[mapping.srcPropCode];
                const tgtPropName = this.mappings.propertyCodes[mapping.tgtPropCode];
                
                console.log(`   [Praxis DEBUG] Property code lookup: srcPropCode=${mapping.srcPropCode}, srcPropName=${srcPropName}, tgtPropCode=${mapping.tgtPropCode}, tgtPropName=${tgtPropName}`);
                console.log(`   [Praxis DEBUG] Available propertyCodes: ${JSON.stringify(Object.keys(this.mappings.propertyCodes).slice(0, 10))}...`); // Show first 10 for debugging
                
                if (!srcPropName) { 
                    console.warn(`[Praxis Inserter] Skipping mapping: Source property name not found for code ${mapping.srcPropCode}`);
                    skippedCount++;
                    continue; 
                }
                if (!tgtPropName) { 
                    console.warn(`[Praxis Inserter] Skipping mapping: Target property name not found for code ${mapping.tgtPropCode}`);
                    skippedCount++;
                    continue; 
                }

                // Use elementum *names* (not codes) + prop names to get full key for UUID lookup
                const srcElemName = this.mappings.elementumNames[mapping.srcElemCode];
                const tgtElemName = this.mappings.elementumNames[mapping.tgtElemCode];
                const srcFullKey = `${srcElemName}.${srcPropName}`;
                const tgtFullKey = `${tgtElemName}.${tgtPropName}`;
                
                console.log(`   [Praxis DEBUG] Full key lookup: srcFullKey=${srcFullKey}, tgtFullKey=${tgtFullKey}`);
                
                const srcPropUUID = this.mappings.propertyIds[srcFullKey];
                const tgtPropUUID = this.mappings.propertyIds[tgtFullKey];
                
                if (!srcPropUUID) { 
                    console.warn(`[Praxis Inserter] Skipping mapping: Source property UUID not found for key ${srcFullKey} (Code: ${mapping.srcPropCode})`);
                    console.warn(`   [Praxis DEBUG] Available property keys: ${JSON.stringify(Object.keys(this.mappings.propertyIds).slice(0, 10))}...`); // Show first 10 for debugging
                    skippedCount++;
                    continue; 
                }
                if (!tgtPropUUID) { 
                    console.warn(`[Praxis Inserter] Skipping mapping: Target property UUID not found for key ${tgtFullKey} (Code: ${mapping.tgtPropCode})`);
                    console.warn(`   [Praxis DEBUG] Available property keys: ${JSON.stringify(Object.keys(this.mappings.propertyIds).slice(0, 10))}...`); // Show first 10 for debugging
                    skippedCount++;
                    continue; 
                }

                // 3. Determine Praxis Nature
                const nature = this.mapPraxisNature(mapping.opNotation);
                const logicData = mapping.logicString; // Get the parsed logic string
                
                console.log(`   [Praxis DEBUG] Nature mapping: opNotation=${mapping.opNotation}, mapped nature=${nature}`);

                // 4. Create a distinct Praxis identity when transformation_logic differs on the same (srcProp, tgtProp, nature)
                const praxisId = uuidv4();
                let logicSuffix = '';
                if (logicData && logicData.trim() && logicData.trim() !== '{}') {
                    const crypto = require('crypto');
                    const shortHash = crypto.createHash('sha1').update(logicData.trim()).digest('hex').slice(0, 8);
                    logicSuffix = ` [${shortHash}]`;
                }
                const praxisName = `Praxis: ${srcElemName}.${srcPropName} -> ${tgtElemName}.${tgtPropName} (${nature})${logicSuffix}`;
                console.log(`   Inserting Praxis: ${praxisName}`);
                console.debug(`      [Praxis Inserter] Values: ID=${praxisId}, Name=${praxisName}, Nature=${nature}, SrcElemID=${srcElemUUID}, TgtElemID=${tgtElemUUID}`);
                
                let actualPraxisId;
                try {
                    // Check if this praxis already exists (by name + source + target)
                    const existingPraxis = await client.query(
                        'SELECT id FROM praxis WHERE name = $1 AND source_elementum_id = $2 AND target_elementum_id = $3',
                        [praxisName, srcElemUUID, tgtElemUUID]
                    );
                    
                    if (existingPraxis.rows.length > 0) {
                        // Already exists - update nature, reuse existing id
                        await client.query(
                            'UPDATE praxis SET nature = $1 WHERE id = $2',
                            [nature, existingPraxis.rows[0].id]
                        );
                        actualPraxisId = existingPraxis.rows[0].id;
                        console.log(`   [Praxis DEBUG] Praxis already exists, updated nature. ID: ${actualPraxisId}`);
                    } else {
                        // Insert new
                        const praxisInsertResult = await client.query(
                            'INSERT INTO praxis (id, name, nature, source_elementum_id, target_elementum_id) VALUES ($1, $2, $3, $4, $5) RETURNING id',
                            [praxisId, praxisName, nature, srcElemUUID, tgtElemUUID]
                        );
                        actualPraxisId = praxisInsertResult.rows[0]?.id || praxisId;
                        console.log(`   [Praxis DEBUG] Praxis insert successful, ID: ${actualPraxisId}`);
                    }
                    
                    if (!actualPraxisId) {
                        console.error(`   [Praxis Inserter] Failed to insert/find Praxis record. Skipping property mapping.`);
                        skippedCount++;
                        continue;
                    }
                } catch (praxisError) {
                    console.error(`   [Praxis DEBUG] Error inserting praxis:`, praxisError);
                    console.error(`   [Praxis DEBUG] Query params: [${praxisId}, ${praxisName}, ${nature}, ${srcElemUUID}, ${tgtElemUUID}]`);
                    skippedCount++;
                    continue;
                }

                // 5. Insert Praxis Property Mapping (including transformation_logic)
                const mappingId = uuidv4();
                console.log(`      Inserting Praxis Property Mapping: ${srcPropName} -> ${tgtPropName} (Logic: ${logicData ? logicData.substring(0, 50) + '...' : 'None'})`);
                console.debug(`         [Praxis Inserter] Values: ID=${mappingId}, PraxisID=${actualPraxisId}, SrcPropID=${srcPropUUID}, TgtPropID=${tgtPropUUID}, Logic=${logicData}`);
                
                try {
                    await client.query(
                        'INSERT INTO praxis_property_mapping (id, praxis_id, source_property_id, target_property_id, transformation_logic) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (praxis_id, source_property_id, target_property_id) DO UPDATE SET transformation_logic = EXCLUDED.transformation_logic',
                        [mappingId, actualPraxisId, srcPropUUID, tgtPropUUID, logicData]
                    );
                    console.log(`   [Praxis DEBUG] Property mapping insert successful, ID: ${mappingId}`);
                    successCount++;
                } catch (mappingError) {
                    console.error(`   [Praxis DEBUG] Error inserting property mapping:`, mappingError);
                    console.error(`   [Praxis DEBUG] Query params: [${mappingId}, ${praxisId}, ${srcPropUUID}, ${tgtPropUUID}, ${logicData}]`);
                    skippedCount++;
                }

            } catch (err) {
                console.error(`[Praxis Inserter] Error processing mapping ${JSON.stringify(mapping)}:`, err);
                skippedCount++;
            }
        }
        console.log(`   [Inserter] Praxis mapping insertion complete. Success: ${successCount}, Skipped: ${skippedCount}`);
    }

    async insertCycloWorkflows(client, cycloWorkflows) {
        console.log(`   [Inserter] Received ${cycloWorkflows.length} cyclo workflows.`);
        if (!cycloWorkflows || cycloWorkflows.length === 0) {
            console.log("   [Inserter] No cyclo workflows to insert.");
            return;
        }

        // Regex to find all occurrences of the praxis mapping pattern (Unicode-safe elementum codes)
        const stepExtractionRegex = /<[^\s.,<>()[\]]+\.[^>]+>\s*\(([tvin])(?::.*?)?\)\s*<[^\s.,<>()[\]]+\.[^>]+>/g;

        let workflowCounter = 0;
        const usedCycloNames = new Set();
        for (const workflow of cycloWorkflows) {
            workflowCounter++;
            let baseName = (workflow.name && String(workflow.name).trim()) || `Cyclo Workflow #${workflowCounter}`;
            let cycloName = baseName;
            if (usedCycloNames.has(cycloName)) {
                cycloName = `${baseName} (#${workflowCounter})`;
            }
            usedCycloNames.add(cycloName);
            const cycloId = uuidv4();

            try {
                // 1. Insert or find existing Cyclo record
                let actualCycloId;
                const existingCyclo = await client.query(
                    'SELECT id FROM cyclo WHERE name = $1', [cycloName]
                );
                if (existingCyclo.rows.length > 0) {
                    actualCycloId = existingCyclo.rows[0].id;
                    // Clear old step links - rebuild fresh from current CSchema
                    await client.query('DELETE FROM cyclo_praxis WHERE cyclo_id = $1', [actualCycloId]);
                    console.log(`   Cyclo already exists: ${cycloName} (ID: ${actualCycloId}) - cleared old step links`);
                } else {
                    await client.query(
                        'INSERT INTO cyclo (id, name) VALUES ($1, $2)',
                        [cycloId, cycloName]
                    );
                    actualCycloId = cycloId;
                    console.log(`   Inserted Cyclo: ${cycloName} (ID: ${cycloId})`);
                }

                // 2. Parse the rawSteps string using global regex match
                let sequence = 0;
                const steps = workflow.rawSteps.match(stepExtractionRegex); // Find all matches

                if (!steps) {
                    console.warn(`      [Cyclo Inserter] No valid steps found in rawSteps for ${cycloName}: ${workflow.rawSteps}`);
                    continue; // Skip this workflow if no steps could be extracted
                }

                console.debug(`      [Cyclo Inserter] Found ${steps.length} potential steps for ${cycloName}:`, steps);

                for (const stepString of steps) {
                    // Reuse the updated propMappingRegex to parse each extracted step string
                    const match = stepString.trim().match(this.propMappingRegex);
                    if (!match) {
                        // This shouldn't happen if stepExtractionRegex worked, but good to check
                        console.warn(`      [Cyclo Inserter] Could not re-parse extracted step string in workflow ${cycloName}: "${stepString}"`);
                        continue;
                    }

                    sequence++;
                    // Groups: 1=srcElem, 2=srcProp, 3=op, 4=logic (optional), 5=tgtElem, 6=tgtProp
                    const [, srcElemCode, srcPropCode, opNotation, logicString, tgtElemCode, tgtPropCode] = match;
                    const parsedLogic = logicString ? logicString.trim() : null;
                    console.log(`      Processing Cyclo Step ${sequence}: ${srcElemCode}.${srcPropCode} -> ${tgtElemCode}.${tgtPropCode} (${opNotation}${parsedLogic ? ':...' : ''})`);

                    // 3. Find the corresponding Praxis ID for this step
                    const srcElemUUID = this.mappings.elementumIds[srcElemCode];
                    const tgtElemUUID = this.mappings.elementumIds[tgtElemCode];
                    const nature = this.mapPraxisNature(opNotation);

                    if (!srcElemUUID || !tgtElemUUID || !nature) {
                        console.warn(`      [Cyclo Inserter] Could not find required info (UUIDs/Nature) for step ${sequence} in ${cycloName}. SrcElemCode:${srcElemCode}(${srcElemUUID}), TgtElemCode:${tgtElemCode}(${tgtElemUUID}), Nature:${nature}. Skipping.`);
                        continue;
                    }

                    // Find property UUIDs (required to identify the specific praxis we need)
                    const srcPropName = this.mappings.propertyCodes[srcPropCode];
                    const tgtPropName = this.mappings.propertyCodes[tgtPropCode];
                    const srcElemName = this.mappings.elementumNames[srcElemCode];
                    const tgtElemName = this.mappings.elementumNames[tgtElemCode];
                    const srcFullKey = `${srcElemName}.${srcPropName}`;
                    const tgtFullKey = `${tgtElemName}.${tgtPropName}`;
                    const srcPropUUID = this.mappings.propertyIds[srcFullKey];
                    const tgtPropUUID = this.mappings.propertyIds[tgtFullKey];

                    if (!srcPropName || !tgtPropName || !srcElemName || !tgtElemName) {
                         console.warn(`      [Cyclo Inserter] Could not resolve names for step ${sequence} (${srcElemCode}.${srcPropCode} -> ${tgtElemCode}.${tgtPropCode}). Skipping step.`);
                         continue;
                    }
                    
                    // Look for the praxis by name (including logic hash suffix so distinct transformations on the same properties never collide)
                    let stepLogicSuffix = '';
                    if (parsedLogic && parsedLogic.trim() && parsedLogic.trim() !== '{}') {
                        const crypto = require('crypto');
                        const shortHash = crypto.createHash('sha1').update(parsedLogic.trim()).digest('hex').slice(0, 8);
                        stepLogicSuffix = ` [${shortHash}]`;
                    }
                    const expectedPraxisName = `Praxis: ${srcElemName}.${srcPropName} -> ${tgtElemName}.${tgtPropName} (${nature})${stepLogicSuffix}`;
                    
                    console.debug(`         [Cyclo Inserter] Looking for Praxis with name: "${expectedPraxisName}"`);
                    
                    // Simple lookup by name only - no JOIN needed since names are unique
                    const praxisResult = await client.query(
                        'SELECT id FROM praxis WHERE name = $1',
                        [expectedPraxisName]
                    );

                    let praxisId;
                    if (praxisResult.rows.length === 0) {
                        // Praxis doesn't exist yet - CREATE it inline (cyclos can define new praxis)
                        console.log(`      [Cyclo Inserter] No existing praxis "${expectedPraxisName}". Creating inline praxis for cyclo step.`);
                        const newPraxisId = uuidv4();
                        
                        // Check if it exists by source/target/nature first (broader match)
                        const existingByElements = await client.query(
                            'SELECT id FROM praxis WHERE name = $1', [expectedPraxisName]
                        );
                        
                        if (existingByElements.rows.length > 0) {
                            praxisId = existingByElements.rows[0].id;
                            console.log(`         [Cyclo Inserter] Found existing praxis by name: ${praxisId}`);
                        } else {
                            // Insert the new praxis
                            const insertResult = await client.query(
                                'INSERT INTO praxis (id, name, nature, source_elementum_id, target_elementum_id) VALUES ($1, $2, $3, $4, $5) RETURNING id',
                                [newPraxisId, expectedPraxisName, nature, srcElemUUID, tgtElemUUID]
                            );
                            praxisId = insertResult.rows[0].id;
                            console.log(`         [Cyclo Inserter] Created inline praxis: ${praxisId}`);
                            
                            // Also create the property mapping if we have property UUIDs
                            if (srcPropUUID && tgtPropUUID) {
                                const mappingId = uuidv4();
                                await client.query(
                                    'INSERT INTO praxis_property_mapping (id, praxis_id, source_property_id, target_property_id, transformation_logic) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (praxis_id, source_property_id, target_property_id) DO NOTHING',
                                    [mappingId, praxisId, srcPropUUID, tgtPropUUID, parsedLogic]
                                );
                                console.log(`         [Cyclo Inserter] Created inline property mapping for praxis`);
                            }
                        }
                    } else {
                        praxisId = praxisResult.rows[0].id;
                        console.debug(`         [Cyclo Inserter] Found praxis: ${praxisId}`);
                    }

                    // 4. Insert into cyclo_praxis
                    const cycloPraxisId = uuidv4();
                    console.log(`         Inserting Cyclo-Praxis Link: Cyclo=${actualCycloId}, Praxis=${praxisId}, Sequence=${sequence}`);
                    await client.query(
                        'INSERT INTO cyclo_praxis (id, cyclo_id, praxis_id, sequence) VALUES ($1, $2, $3, $4) ON CONFLICT (cyclo_id, praxis_id) DO UPDATE SET sequence = EXCLUDED.sequence',
                        [cycloPraxisId, actualCycloId, praxisId, sequence]
                    );
                } // End loop through steps

            } catch (err) {
                console.error(`[Cyclo Inserter] Error processing workflow ${cycloName}:`, err);
            }
        } // End loop through workflows
        console.log("   [Inserter] Cyclo workflow insertion complete.");
    }

    async insertElementumSection(client, name, elementumCode, dependencies, roles, roles2, properties) {
        console.log(`   [Elementum] Processing section: ${name}`);
        
        // Special debug for IRSNotice
        if (elementumCode === 'B') {
            console.log(`   [CRITICAL DEBUG] Processing IRSNotice elementum`);
            console.log(`   [CRITICAL DEBUG] Properties string: "${properties}"`);
            
            // Test the regex specifically for the Щ property
            if (properties.includes('Щ')) {
                console.log(`   [CRITICAL DEBUG] Found Щ in properties string`);
                const testRegex = /([\w\u00c0-\u04ff]+?)(?:\(\[([^)]+)\]\)|(?:\(([^)]+)\)))(!?)/g;
                let testMatch;
                while ((testMatch = testRegex.exec(properties)) !== null) {
                    console.log(`   [CRITICAL DEBUG] Matched: ${JSON.stringify(testMatch)}`);
                }
            }
        }
        
        // Generate a random UUID
        const uuid = uuidv4();

        const isComposite = name.includes('/'); // If name has '/' then it's a COMPOSITE
        const elementumType = isComposite ? 'COMPOSITE' : 'STRUCTURAL';
        const visibilityScope = name.split(',')[1] || null;

        // Map the roles
        let roleIds = [];
        if (roles && roles.length > 0) {
            roleIds = roles.split('').map(roleCode => {
                const roleId = this.mappings.roleIds[roleCode];
                if (!roleId) {
                    console.warn(`   [Elementum Warn] Role code not found: ${roleCode}`);
                }
                return roleId;
            }).filter(id => id);
        }

        // Map the roles2
        let roleIds2 = [];
        if (roles2 && roles2.length > 0) {
            roleIds2 = roles2.split('').map(roleCode => {
                const roleId = this.mappings.roleIds[roleCode];
                if (!roleId) {
                    console.warn(`   [Elementum Warn] Role code not found: ${roleCode}`);
                }
                return roleId;
            }).filter(id => id);
        }

        // Insert the Elementum
        try {
            const query = `
                INSERT INTO elementum (id, name, code, type, visibility_scope)
                VALUES ($1, $2, $3, $4, $5)
                RETURNING id
            `;
            const values = [uuid, name.split('/')[0].split(',')[0], elementumCode, elementumType, visibilityScope];
            const result = await client.query(query, values);
            console.log(`   [Elementum Inserter] Values: ID=${uuid}, Name=${name.split('/')[0].split(',')[0]}, Code=${elementumCode}, Type=${elementumType}, Visibility=${visibilityScope}`);
            
            // Store the mapping for future reference
            this.mappings.elementumIds[elementumCode] = uuid;

            // Process Dependencies
            if (dependencies && dependencies.length > 0) {
                await this.insertDependencies(client, uuid, dependencies);
            }

            // Process Properties
            if (properties && properties.length > 0) {
                // Updated regex to handle array notation like Щ[(s)]!
                // Captures: 1=code, 2=array bracket content, 3=regular type, 4=required marker
                console.log(`   [Properties] Raw properties string for ${name}: ${properties}`);
                
                // Special debug for the property regex
                const propRegex = /([\w\u00c0-\u04ff]+?)(?:\(\[([^)]+)\]\)|(?:\(([^)]+)\)))(!?)/g;
                
                let match;
                while ((match = propRegex.exec(properties)) !== null) {
                    const [, code, arrayType, standardType, requiredMarker] = match;
                    console.log(`   [Property Debug] Matched: code=${code}, arrayType=${arrayType}, standardType=${standardType}, required=${!!requiredMarker}`);
                    
                    const isArray = !!arrayType;
                    const actualType = arrayType || standardType;
                    
                    // Get the property name from the mappings
                    const propertyName = this.mappings.propertyCodes[code];
                    
                    if (propertyName) {
                        let valueType;
                        let subType = null;
                        
                        // Convert the type marker to a value type
                        switch (actualType) {
                            case 's': valueType = 'STRING'; break;
                            case 'i': valueType = 'INTEGER'; break;
                            case 'f': valueType = 'FLOAT'; break;
                            case 'd': valueType = 'DATE'; break;
                            case 'b': valueType = 'BOOLEAN'; break;
                            case 'a': valueType = 'ARRAY'; break;
                            case 'o': valueType = 'OBJECT'; break;
                            case 'e': valueType = 'ENUM'; break;
                            default:
                                if (actualType.includes('(')) {
                                    // Handle nested types if needed
                                    const parts = actualType.split('(');
                                    valueType = this.getTypeFromMarker(parts[0]);
                                    // Extract subtype from parentheses
                                    subType = parts[1].replace(')', '');
                                } else {
                                    valueType = 'STRING'; // Default
                                }
                        }
                        
                        // If this is an array, adjust the valueType
                        if (isArray) {
                            console.log(`   [Property Debug] Found ARRAY property: ${code}[(${actualType})] -> ${propertyName}`);
                            valueType = 'ARRAY';
                            subType = this.getTypeFromMarker(actualType);
                        }
                        
                        // Insert the property
                        const propertyUuid = uuidv4();
                        const propertyQuery = `
                            INSERT INTO property (id, elementum_id, key, value_type, sub_type, required)
                            VALUES ($1, $2, $3, $4, $5, $6)
                            RETURNING id
                        `;
                        
                        const propertyValues = [
                            propertyUuid,
                            uuid,
                            propertyName,
                            valueType,
                            subType,
                            !!requiredMarker
                        ];
                        
                        console.log(`   [Property Inserter] Values: ID=${propertyUuid}, ElementumID=${uuid}, Key=${propertyName}, Type=${valueType}${subType ? ', SubType=' + subType : ''}, Required=${!!requiredMarker}`);
                        
                        try {
                            await client.query(propertyQuery, propertyValues);
                            
                            // Store property ID mapping
                            const propertyKey = `${name.split('/')[0].split(',')[0]}.${propertyName}`;
                            this.mappings.propertyIds[propertyKey] = propertyUuid;
                            console.log(`   [Property Mapping] Added: ${propertyKey} -> ${propertyUuid}`);
                        } catch (err) {
                            console.error(`   [Property Error] Failed to insert property ${propertyName}: ${err.message}`);
                        }
                    } else {
                        console.warn(`   [Property Warn] Property code not found: ${code}`);
                    }
                }
            }

            return uuid;
        } catch (err) {
            console.error(`   [Elementum Error] Failed to insert elementum ${name}: ${err.message}`);
            throw err;
        }
    }
    
    // Helper method to convert type marker to value type
    getTypeFromMarker(marker) {
        switch (marker) {
            case 's': return 'STRING';
            case 'i': return 'INTEGER';
            case 'f': return 'FLOAT';
            case 'd': return 'DATE';
            case 'b': return 'BOOLEAN';
            case 'a': return 'ARRAY';
            case 'o': return 'OBJECT';
            case 'e': return 'ENUM';
            default: return 'STRING'; // Default
        }
    }
}

module.exports = CschemaPopulatorService;