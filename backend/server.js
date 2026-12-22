
require("dotenv").config();

const express = require("express");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

// Basic server health check
app.get("/", (req, res) => {
    res.json({
        message: "ASYMPTOTE backend is running!",
        status: "online"
    });
});

// Connection test
app.get("/health", (req, res) => {
    res.json({ status: "healthy" });
});

// Socket.IO connections
io.on("connection", (socket) => {
    console.log(`Player connected: ${socket.id}`);

    socket.emit("server:welcome", {
        message: "Welcome to ASYMPTOTE!"
    });

    socket.on("disconnect", () => {
        console.log(`Player disconnected: ${socket.id}`);
    });
});

// Start server
const PORT = process.env.PORT || 3000;

server.listen(PORT, "0.0.0.0", () => {
    console.log(`ASYMPTOTE server running on port ${PORT}`);
});