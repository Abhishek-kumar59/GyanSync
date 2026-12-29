import axios from 'axios';

// The Gemini key stays on the server. The browser calls our own API.
const BASE_URL = (import.meta.env.VITE_API_URL || 'http://localhost:5000').replace(/\/$/, '');

export interface ChatPart {
  role: 'user' | 'model';
  parts: { text: string }[];
}

export const getStudyAdvice = async (history: ChatPart[]) => {
  try {
    const token = localStorage.getItem('token');
    const response = await axios.post(
      `${BASE_URL}/api/gemini`,
      { history },
      {
        headers: { Authorization: `Bearer ${token}` },
        timeout: 30000
      }
    );
    return response.data.response || "I'm sorry, I couldn't process that.";
  } catch (error) {
    console.error('Gemini API Error:', error);
    return 'The study assistant is currently taking a break. Please try again later.';
  }
};
