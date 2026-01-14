// setup-database.js
const mysql = require('mysql2/promise');
require('dotenv').config();

const DB_CONFIG = {
    host: process.env.DB_HOST || 'localhost',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || 'root',
    port: process.env.DB_PORT || 3306
};

async function setupDatabase() {
    try {
        console.log('🔧 Setting up database...');
        
        // Create connection to MySQL server
        const connection = await mysql.createConnection(DB_CONFIG);
        
        // Create database if it doesn't exist
        await connection.execute(`CREATE DATABASE IF NOT EXISTS \`${process.env.DB_NAME || 'moxzilla'}\``);
        
        console.log('✅ Database created or already exists');
        
        // Close connection
        await connection.end();
        
        console.log('✅ Database setup complete!');
        console.log('');
        console.log('📋 Next steps:');
        console.log('1. The database tables will be created automatically when the server starts');
        console.log('2. Default data will be inserted on first run');
        console.log('3. Visit /api/health to verify the server is running');
        
        process.exit(0);
    } catch (error) {
        console.error('❌ Database setup failed:', error.message);
        console.log('');
        console.log('🔧 Troubleshooting:');
        console.log('1. Make sure MySQL is running');
        console.log('2. Check your database credentials in .env file');
        console.log('3. Verify MySQL user has CREATE DATABASE privileges');
        process.exit(1);
    }
}

setupDatabase();